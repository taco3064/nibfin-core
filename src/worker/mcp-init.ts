// The MCP tool `init`: it runs the routes of `init.ts` on the repository's
// installation, plan first, and applies only a plan the user confirmed, named by its
// hash (Proposal R5.21). It changes nothing on the user's hosts; it only says when
// none of theirs serves the installation.
import { appSlug, repoInstallation } from "./github-app.ts";
import { repoAccess } from "./github-user.ts";
import { quotaCode, WorkerError } from "./http.ts";
import { type InitStep, notInstalled, type Step } from "./init.ts";
import { queueOf } from "./installation-object.ts";
import { ObjectQuota } from "./mcp-ask.ts";
import type { Tool, ToolContext } from "./mcp-tools.ts";
import { repository } from "./repo-name.ts";
import {
  counted,
  countOf,
  subrequestLimit,
  usedHeader,
} from "./subrequests.ts";

export const initTool: Tool["definition"] = {
  name: "init",
  title: "Set up repository",
  description:
    "Set up Nibfin in a GitHub repository and register you there. Without admin " +
    "rights it only registers you. As the repository's admin it also: creates the " +
    "Nibfin labels; changes repository settings (pull requests only from " +
    "collaborators, head branches kept after merge, only rebase merge); turns off " +
    "\"require branches to be up to date\" and creates or completes a ruleset on the " +
    "default branch (pull request required, a new push dismisses earlier approvals, " +
    "all conversations must be resolved before merging, no force push or deletion, " +
    "and in the traditional delivery mode the CI jobs as required checks); and opens " +
    "a PR that " +
    "deletes old Nibfin workflow files. It changes nothing on your machines. Call " +
    "without `hash` for the plan, show it to the user and ask; only after they " +
    "agree, call again with the plan's `hash`.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "OWNER/REPO, or github.com/OWNER/REPO" },
      hash: { type: "string", description: "The hash of the plan the user confirmed" },
      discovery: {
        type: "string",
        description: "The `discovery` of the answer before; pass it back unchanged",
      },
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
  discovery?: string;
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
  body: object,
): Promise<Answer> {
  const { env, origin, token, count } = call;
  count.used += 1;
  const url = `${origin}/installations/${installation}/repos/${repo}/init/${step}`;
  const answer = await queueOf(env, installation).fetch(new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, [usedHeader]: String(count.used) },
    body: JSON.stringify(body),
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
    ? [
        "None of your stations serves this installation. Run " +
      `\`gh nibfin init -R ${repo}\` on your station's machine to make it serve ` +
      "the installation. A station added with `gh nibfin station add` before any " +
      "`init` is installed but does not start until this command runs on its machine. " +
      "If you have no station yet, `setup` gives the steps to add one, and once this " +
      "repository is registered it needs no further `gh nibfin init`.",
      ]
    : [];

const failureLine = ({ code, message }: Body) => `${code}: ${message}`;

/** What to add to a "call init again" so that the search for CI jobs continues. */
const withDiscovery = (discovery: string | undefined, word = "and") =>
  (discovery === undefined ? "" : ` ${word} discovery "${discovery}"`);

/** A plan for the user to confirm, after the lines of `first`. */
function planned(body: Body, repo: string, first: string[] = []): ToolResult {
  if (body.hash === undefined) {
    const cursor = withDiscovery(body.discovery, "with");
    const again = `The plan did not fit in one request; call init again${cursor}.`;
    return text([...first, again, ...planLines(body)], body);
  }
  return text([
    ...first,
    `Plan of init for ${repo}:`,
    ...planLines(body),
    ...noStation(body, repo),
    "Show this plan to the user and ask whether to apply it. Only if they agree, " +
    `call init again with hash "${body.hash}"${withDiscovery(body.discovery)}.`,
  ], body);
}

/** Applies the confirmed plan and, where the request has room, reads it back. */
async function applied(
  call: InitCall,
  installation: number,
  repo: string,
  hash: string,
  discovery: string | undefined,
): Promise<ToolResult> {
  const apply = await ask(call, installation, repo, "apply", { hash, discovery });
  if (apply.body.code === "PLAN_CHANGED") {
    return planned(apply.body.plan!, repo, [failureLine(apply.body)]);
  }
  if (!apply.ok) {
    return text([failureLine(apply.body)], apply.body, true);
  }
  const done = apply.body.steps!
    .map((step) => `- ${step.id}: ${step.done === true ? "done" : "not done"}`);
  const again = (cursor: string | undefined) =>
    `Call init again with the same hash "${hash}"${withDiscovery(cursor)} to finish.`;
  const cursor = apply.body.discovery ?? discovery;
  const lines = [`Apply: ${apply.body.state}`, ...done];
  // The object's own call is one more subrequest, and its reads need room after it.
  if (call.count.used + 1 >= subrequestLimit) {
    const skipped = "The read-back did not fit in this request.";
    return text([...lines, skipped, again(cursor)], { apply: apply.body });
  }
  const read =
    await ask(call, installation, repo, "readback", { discovery: cursor });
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
    ...(partial ? [again(read.body.discovery ?? cursor)] : []),
  );
  const data = { apply: apply.body, readback: read.body };
  return text(lines, data, !read.ok && !partial);
}

/** Runs the tool; a failure before the object answers is thrown as a `WorkerError`. */
export async function init(
  call: InitCall,
  args: { repo?: string; hash?: string; discovery?: string },
): Promise<ToolResult> {
  // The tool's schema has made sure of the types and that `repo` is there.
  const repo = repository(args.repo!);
  const { hash, discovery } = args;
  if (hash !== undefined && !/^[0-9a-f]{64}$/.test(hash)) {
    const message = "`hash` must be the hash of a plan";
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
  const installation = await installationFor(call, repo);
  if (hash !== undefined) {
    return applied(call, installation, repo, hash, discovery);
  }
  const plan = await ask(call, installation, repo, "plan", { discovery });
  return plan.ok
    ? planned(plan.body, repo)
    : text([failureLine(plan.body)], plan.body, true);
}
