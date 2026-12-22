// Which status checks `init` may require, as `gh nibfin init` decides it: only in a
// repository whose delivery waits for PR CI (Proposal R3.58), and only the jobs of the
// workflows that run on every pull request into the default branch (R5.76, R5.77).
//
// One request reads a capped number of workflow files. What was found so far travels to
// the caller as an opaque cursor, which the caller sends back; the Worker stores none of
// it (R2.12).
import { parseDocument } from "yaml";
import { configFileName, legacyConfigFileName } from "../config/file-name.ts";
import type { Contents } from "./contents.ts";
import { WorkerError } from "./http.ts";
import type { RepoCalls, Workflow } from "./init-github.ts";
import { type Check, initAgain } from "./init-ruleset.ts";
import { OutOfRoom } from "./subrequests.ts";

/**
 * The workflow files one request reads. Each takes up to four subrequests, which leaves
 * the rest of `init` its room among the 50.
 */
export const filesPerRequest = 5;

/** The longest cursor, which leaves room in a request body of 16 KiB. */
export const maxCursor = 12 * 1024;

export interface Mode {
  afterMerge: boolean;
  note?: string;
}

const problems = {
  "not-file": "it is not a file",
  "too-large": "GitHub did not return its content inline",
};

/** Whether the settings wait for CI, or why their text does not say. */
function waitForCi(text: string): boolean | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "it is not a JSON object";
  }
  if (!Object.hasOwn(value, "waitForCi")) {
    return false;
  }
  const { waitForCi: wait } = value as { waitForCi: unknown };
  return typeof wait === "boolean" ? wait : "waitForCi is not a boolean";
}

/**
 * The delivery mode the default branch's settings give. For `init`, a file that cannot
 * be read as settings, or only the old root file, counts as after-merge mode with a note.
 */
export function modeOf(
  settings: Contents | undefined,
  legacy: boolean,
  { repo, branch }: { repo: string; branch: string },
): Mode {
  if (settings === undefined) {
    return legacy
      ? {
          afterMerge: true,
          note: `${legacyConfigFileName} at the root of ${branch} of ${repo} is no ` +
            `longer read; move it to ${configFileName}. Until then init counts the ` +
            "repository as after-merge mode and adds no required status check " +
            "because of it",
        }
      : { afterMerge: true };
  }
  const wait = "text" in settings ? waitForCi(settings.text) : problems[settings.problem];
  return typeof wait === "boolean"
    ? { afterMerge: !wait }
    : {
        afterMerge: true,
        note: `${configFileName} on ${branch} of ${repo} cannot be parsed (${wait}), ` +
          "so init adds no required status check because of it",
      };
}

export async function readMode(
  calls: RepoCalls,
  repo: string,
  branch: string,
): Promise<Mode> {
  const settings = await calls.file(configFileName, branch, "REPO_UNREADABLE");
  const legacy = settings === undefined &&
    await calls.file(legacyConfigFileName, branch, "REPO_UNREADABLE") !== undefined;
  return modeOf(settings, legacy, { repo, branch });
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isScalar = (value: unknown) => typeof value !== "object" || value === null;

/** The strings of a string or a list of strings. */
const scalars = (value: unknown) =>
  (Array.isArray(value) ? value : [value]).filter(isScalar).map(String);

/**
 * Whether a workflow's `on:` has `pull_request` (`on`), and whether it then runs on
 * every pull request into `branch` (`every`): no filter lets GitHub skip it, which would
 * leave a required check of it pending. Throws for a file that is not a workflow.
 */
export function pullRequestTrigger(
  text: string,
  branch: string,
): { on: boolean; every: boolean } {
  const document = parseDocument(text, { logLevel: "error" });
  if (document.errors.length > 0) {
    throw new Error(document.errors[0].message);
  }
  // Throws past the default limit of aliases.
  const value: unknown = document.toJS();
  if (value !== null && !isMap(value)) {
    throw new Error("it is not a map");
  }
  const events = value?.on ?? [];
  if (Array.isArray(events) && !events.every(isScalar)) {
    throw new Error("on: has a non-string list item");
  }
  const names = isMap(events) ? Object.keys(events) : scalars(events);
  if (!names.includes("pull_request")) {
    return { on: false, every: false };
  }
  const settings = isMap(events) ? events.pull_request : undefined;
  const filtered = isMap(settings) && Object.entries(settings).some(([key, filter]) =>
    key === "paths" || key === "paths-ignore" || key === "branches-ignore" ||
    (key === "branches" && !scalars(filter).includes(branch)) ||
    (key === "types" && !scalars(filter).includes("synchronize")));
  return { on: true, every: !filtered };
}

const outcomes = ["filtered", "noRun", "notPullRequest"] as const;
/** What a workflow gives: its checks as `[name, app id]`, or why it gives none. */
type Result = (typeof outcomes)[number] | Array<[string, number]>;

const isCheck = (check: unknown) =>
  Array.isArray(check) && check.length === 2 && typeof check[0] === "string" &&
  check[0] !== "" && Number.isSafeInteger(check[1]) && (check[1] as number) >= 0;

const isResult = (value: unknown) =>
  (outcomes as readonly unknown[]).includes(value) ||
  (Array.isArray(value) && value.length > 0 && value.every(isCheck));

const base64url = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/**
 * The head and results a cursor holds; undefined for one that is too long or not of the
 * shape `init` writes. It is the caller's input: all it can change is which check names
 * the plan proposes, which the user confirms by the plan's hash.
 */
export function decodeCursor(
  cursor: unknown,
): { head: string; results: Map<number, Result> } | undefined {
  if (typeof cursor !== "string" || cursor.length > maxCursor) {
    return undefined;
  }
  try {
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!isMap(value) || typeof value.h !== "string" || !isMap(value.w)) {
      return undefined;
    }
    const entries = Object.entries(value.w);
    if (!entries.every(([id, result]) => /^\d+$/.test(id) && isResult(result))) {
      return undefined;
    }
    const results = new Map(
      entries.map(([id, result]) => [Number(id), result as Result]));
    return { head: value.h, results };
  } catch {
    return undefined;
  }
}

function encodeCursor(head: string, results: Map<number, Result>): string {
  const cursor = base64url(JSON.stringify({ h: head, w: Object.fromEntries(results) }));
  if (cursor.length > maxCursor) {
    const message = "The CI jobs of this repository do not fit in the discovery " +
      `cursor of at most ${maxCursor} characters; set the required status checks ` +
      "yourself";
    throw new WorkerError(502, "WORKFLOWS_UNREADABLE", message);
  }
  return cursor;
}

/** Where discovery is: the cursor to answer, kept current as workflows are read. */
export interface Progress {
  cursor?: string;
}

/** Whether a listed workflow is a readable file that is not one of Nibfin's own. */
function candidate({ path, state }: Workflow): boolean {
  const directory = ".github/workflows/";
  const name = path.slice(directory.length);
  return state === "active" && path.startsWith(directory) && name !== "" &&
    !name.includes("/") && !name.startsWith("nibfin-");
}

/** What one workflow gives, read at the commit `head`. */
async function readWorkflow(
  calls: RepoCalls,
  { id, path }: Workflow,
  { repo, branch, head }: { repo: string; branch: string; head: string },
): Promise<Result> {
  const unreadable = (why: string) =>
    new WorkerError(502, "WORKFLOWS_UNREADABLE", `Reading ${path} of ${repo}: ${why}`);
  const file = await calls.file(path, head, "WORKFLOWS_UNREADABLE");
  if (file === undefined) {
    return "notPullRequest";
  }
  if (!("text" in file)) {
    throw unreadable(problems[file.problem]);
  }
  let trigger: ReturnType<typeof pullRequestTrigger>;
  try {
    trigger = pullRequestTrigger(file.text, branch);
  } catch (error) {
    throw unreadable(`parse the workflow: ${(error as Error).message}`);
  }
  if (!trigger.every) {
    return trigger.on ? "filtered" : "notPullRequest";
  }
  const run = await calls.latestPullRequestRun(id);
  const jobs = run === undefined ? [] : await calls.runJobs(run);
  const named = jobs.filter(({ name }) => name !== "");
  if (named.length === 0) {
    return "noRun";
  }
  // The jobs of one run report through the same app.
  const app = await calls.checkRunApp(named[0].id);
  return [...new Set(named.map(({ name }) => name))].map((name) => [name, app]);
}

/**
 * The checks of the workflows that run on every pull request, and a note for each pull
 * request workflow that gives none. Throws `OutOfRoom` with `progress` kept when more
 * files are left than one request reads.
 */
export async function discover(
  calls: RepoCalls,
  repo: string,
  branch: string,
  progress: Progress,
): Promise<{ checks: Check[]; notes: string[] }> {
  const head = await calls.head(branch);
  if (head === "") {
    const message = `The branch ${branch} does not exist`;
    throw new WorkerError(502, "REPO_UNREADABLE", message);
  }
  const workflows = (await calls.workflows()).filter(candidate);
  const saved = decodeCursor(progress.cursor);
  // Results of another commit, or of workflows no longer listed, are read again.
  const results = new Map<number, Result>();
  for (const { id } of workflows) {
    const result = saved?.head === head ? saved.results.get(id) : undefined;
    if (result !== undefined) {
      results.set(id, result);
    }
  }
  progress.cursor = encodeCursor(head, results);
  let read = 0;
  for (const workflow of workflows) {
    if (results.has(workflow.id)) {
      continue;
    }
    // The cap answers `partial` as running out of subrequests does.
    if (read === filesPerRequest) {
      throw new OutOfRoom();
    }
    read += 1;
    const result = await readWorkflow(calls, workflow, { repo, branch, head });
    results.set(workflow.id, result);
    progress.cursor = encodeCursor(head, results);
  }
  const checks: Check[] = [];
  const notes: string[] = [];
  for (const { id, name, path } of workflows) {
    const result = results.get(id)!;
    const skipped = (why: string) =>
      notes.push(`workflow ${name} (${path}) is not a required check: ${why}`);
    if (result === "filtered") {
      skipped("it does not run on every pull request");
    } else if (result === "noRun") {
      skipped("no run on a pull request yet; " + initAgain(repo) +
        " after it has run on one");
    } else if (result !== "notPullRequest") {
      for (const [context, app] of result) {
        if (!checks.some((check) => check.context === context)) {
          checks.push(app === 0 ? { context } : { context, integration_id: app });
        }
      }
    }
  }
  return { checks, notes };
}
