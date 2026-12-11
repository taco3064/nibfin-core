// The MCP tool `init`: it runs the routes of `init.ts` on the repository's
// installation, plan first, and applies only a plan the user confirmed, named by its
// hash (Proposal R5.21). It changes nothing on the user's hosts; it only says when
// none of theirs serves the installation.
import { appSlug, repoAccess, repoInstallation } from "./github.ts";
import { quotaCode, WorkerError } from "./http.ts";
import { type InitStep, notInstalled, type Step } from "./init.ts";
import { queueOf } from "./installation-object.ts";
import { ObjectQuota } from "./mcp-ask.ts";
import type { Tool, ToolContext } from "./mcp-tools.ts";
import { repoName } from "./registry.ts";
import {
  counted,
  countOf,
  subrequestLimit,
  usedHeader,
} from "./subrequests.ts";

export const initTool: Tool["definition"] = {
  name: "init",
  description:
    "Set up Nibfin in a GitHub repository: registers you there and, if you are its " +
    "admin, creates the Nibfin labels and opens a PR that deletes old Nibfin workflow " +
    "files. Call without `hash` for the plan, show it to the user and ask; only after " +
    "they agree, call again with the plan's `hash`.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "OWNER/REPO, or github.com/OWNER/REPO" },
      hash: { type: "string", description: "The hash of the plan the user confirmed" },
    },
    required: ["repo"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
};

/** What the tool works with; `count` runs across the attempts of one call. */
export interface InitCall extends ToolContext {
  /** The user's GitHub token of this attempt. */
  token: string;
}

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: object;
  isError?: boolean;
}

/** What the installation's object answered, as far as the tool reads it. */
interface Body {
  state?: string;
  code?: string;
  message?: string;
  hash?: string;
  stations?: number;
  steps?: Array<Partial<Step> & { id: string; done?: boolean; confirmed?: boolean }>;
  notes?: string[];
  plan?: Body;
}

interface Answer {
  ok: boolean;
  body: Body;
}

const text = (lines: string[], structuredContent: object, isError = false): ToolResult =>
  ({
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent,
    ...(isError ? { isError } : {}),
  });

/** `repo` as `owner/name`; only github.com has the App and the Worker. */
function repository(repo: string): string {
  const parts = repo.split("/");
  if (parts.length === 3 && parts[0].toLowerCase() !== "github.com") {
    const message = "Nibfin works only with repositories on github.com, not on " +
      `${parts[0]}: the Nibfin App and Worker exist only there`;
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
  if (parts.length !== 2 && parts.length !== 3) {
    throw new WorkerError(400, "INVALID_ARGUMENT", "`repo` must be OWNER/REPO");
  }
  const [owner, name] = parts.slice(-2);
  return repoName(owner, name);
}

/** The installation that covers `repo`, read as the App. */
async function installationFor(call: InitCall, repo: string): Promise<number> {
  const { app: config, token, count } = call;
  const deps = counted(call.deps, count);
  const { status, id } = await repoInstallation(deps, config, repo);
  if (status !== 404 && typeof id === "number") {
    return id;
  }
  // Only an admin can install the App; anyone else is told to ask one.
  const access = await repoAccess(deps, token, repo);
  throw notInstalled(repo, await appSlug(deps, config), access?.admin === true);
}

async function ask(
  call: InitCall,
  installation: number,
  repo: string,
  step: InitStep,
  body?: object,
): Promise<Answer> {
  const { env, origin, token, count } = call;
  count.used += 1;
  const url = `${origin}/installations/${installation}/repos/${repo}/init/${step}`;
  const answer = await queueOf(env, installation).fetch(new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, [usedHeader]: String(count.used) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const used = answer.headers.get(usedHeader);
  if (used !== null) {
    count.used = countOf(used);
  }
  const found = await answer.clone().json() as Body;
  // Thrown for the tool runner: a refresh for the token, the quota's own answer.
  if (found.code === "USER_TOKEN_INVALID") {
    throw new WorkerError(401, found.code, found.message!);
  }
  if (found.code === quotaCode) {
    throw new ObjectQuota(answer);
  }
  return { ok: answer.ok, body: found };
}

const planLines = ({ steps = [], notes = [] }: Body) => [
  ...steps.map((step) => (step.noChange === true
    ? `- ${step.action} ${step.target}: no change needed`
    : `- ${step.action} ${step.target}: ${step.current} → ${step.next}`)),
  ...notes.map((note) => `Note: ${note}`),
];

/** What to say when none of the user's stations serves the installation. */
const noStation = ({ stations }: Body, repo: string) =>
  stations === 0
    ? ["None of your stations serves this installation. Run `gh nibfin init " +
      `${repo}\` on the station's machine to make one serve it.`]
    : [];

const failureLine = ({ code, message }: Body) => `${code}: ${message}`;

/** A plan for the user to confirm, after the lines of `first`. */
function planned(body: Body, repo: string, first: string[] = []): ToolResult {
  if (body.hash === undefined) {
    const again = "The plan did not fit in one request; call init again.";
    return text([...first, again, ...planLines(body)], body);
  }
  return text([
    ...first,
    `Plan of init for ${repo}:`,
    ...planLines(body),
    ...noStation(body, repo),
    "Show this plan to the user and ask whether to apply it. Only if they agree, " +
    `call init again with hash "${body.hash}".`,
  ], body);
}

/** Applies the confirmed plan and, where the request has room, reads it back. */
async function applied(
  call: InitCall,
  installation: number,
  repo: string,
  hash: string,
): Promise<ToolResult> {
  const apply = await ask(call, installation, repo, "apply", { hash });
  if (apply.body.code === "PLAN_CHANGED") {
    return planned(apply.body.plan!, repo, [failureLine(apply.body)]);
  }
  if (!apply.ok) {
    return text([failureLine(apply.body)], apply.body, true);
  }
  const done = apply.body.steps!
    .map((step) => `- ${step.id}: ${step.done === true ? "done" : "not done"}`);
  const again = `Call init again with the same hash "${hash}" to finish.`;
  const lines = [`Apply: ${apply.body.state}`, ...done];
  // The object's own call is one more subrequest, and its reads need room after it.
  if (call.count.used + 1 >= subrequestLimit) {
    const skipped = "The read-back did not fit in this request.";
    return text([...lines, skipped, again], { apply: apply.body });
  }
  const read = await ask(call, installation, repo, "readback");
  const cut = read.body.state === "partial";
  const partial = apply.body.state === "partial" || cut;
  const checks = (read.body.steps ?? []).map((step) =>
    `- ${step.id}: ${step.confirmed === true ? "confirmed" : "not confirmed"}`);
  lines.push(
    read.ok ? `Read-back: ${read.body.state}` : failureLine(read.body),
    // A partial read-back lists the plan it got to, which confirms nothing.
    ...(cut ? [] : checks),
    ...(read.body.notes ?? []).map((note) => `Note: ${note}`),
    ...noStation(read.body, repo),
    ...(partial ? [again] : []),
  );
  const data = { apply: apply.body, readback: read.body };
  return text(lines, data, !read.ok && !partial);
}

/** Runs the tool; a failure before the object answers is thrown as a `WorkerError`. */
export async function init(
  call: InitCall,
  args: { repo?: string; hash?: string },
): Promise<ToolResult> {
  // The tool's schema has made sure of the types and that `repo` is there.
  const repo = repository(args.repo!);
  const { hash } = args;
  if (hash !== undefined && !/^[0-9a-f]{64}$/.test(hash)) {
    const message = "`hash` must be the hash of a plan";
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
  const installation = await installationFor(call, repo);
  if (hash !== undefined) {
    return applied(call, installation, repo, hash);
  }
  const plan = await ask(call, installation, repo, "plan");
  return plan.ok
    ? planned(plan.body, repo)
    : text([failureLine(plan.body)], plan.body, true);
}
