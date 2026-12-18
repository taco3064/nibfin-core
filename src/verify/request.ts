// The `request` Issue a failed verification round files, or comments on (Proposal
// R3.66). Delivered Issues are only linked, never changed (R3.67).
import {
  type ActingClient,
  addAssignees,
  commentMarker,
  createIssue,
  findMarkedComment,
  issueOfBranch,
  type IssueRef,
  listCommits,
  listOpenIssuesTitled,
  type MergedPullRequest,
  namesNoIssue,
  nibfinLabels,
  readIssueRecord,
  readMergedPullRequests,
  readOwnVerifyStatuses,
  readRepoOwner,
  type Repo,
  setLabels,
  upsertMarkedComment,
} from "../github/index.ts";
import { describeFailure } from "../stages/index.ts";
import { codeOf, temporaryCodes } from "../stages/pending.ts";
import type { LineStep } from "./line.ts";

/** An execution of a stage that has no run or job to link, and why. */
export interface Unstarted {
  text: string;
  errors?: readonly unknown[];
}

/**
 * Why a stage failed: its run's conclusion, how its host job ended, or what stopped
 * the verification job.
 */
export type Failure = (
  | { kind: "run"; conclusion: string | null; attempt?: number }
  | { kind: "job"; jobId: string; code: string; exit?: number }
  | { kind: "error"; error: unknown; lead?: string }
) & {
  /** What the request says of an execution that has nothing to link. */
  first?: Unstarted;
  second?: Unstarted;
  /** Set for an error that is not one of the stage's two executions. */
  outsideStage?: true;
};

/** One stage run of the round; `headSha` is absent when the run could not be read. */
export interface StageRun {
  stage: string;
  url: string | undefined;
  runId: number;
  headSha: string | undefined;
}

export interface FailureReport {
  target: string;
  step: LineStep;
  failure: Failure;
  /** The failed stage's run page, when it has a run. */
  runUrl: string | undefined;
  runs: readonly StageRun[];
  /** The section on the stage's two executions. */
  executions: readonly string[];
}

/** The commits a round covers and what was merged in them. */
interface Range {
  /** The newest verified commit before the target; absent when none was found. */
  previous: string | undefined;
  commits: number;
  pulls: number[];
  /** By number, as the request lists them. */
  issues: number[];
  /** The same Issues, the one merged last first. */
  byMerge: number[];
}

/** The longest failure message a request quotes. */
const messageLimit = 2000;

export const requestTitle = (step: LineStep) =>
  `Verification failed: ${step.stage} (${step.workflow ?? "run"})`;

/**
 * The Issues of the merged pull requests' branches, the one merged last first. An Issue
 * with several of them, such as a later CD fix, counts from its latest; of two merged
 * at the same time, the larger pull request number comes first.
 */
function issuesByMerge(merged: readonly MergedPullRequest[]): number[] {
  const latestFirst = merged.toSorted(
    (a, b) => b.mergedAt - a.mergedAt || b.number - a.number,
  );
  const issues = latestFirst.flatMap(({ headRef }) => issueOfBranch(headRef) ?? []);
  return [...new Set(issues)];
}

/**
 * The commits after the previous verified commit up to `target`, within the first page
 * listed from it, and the pull requests and Issues merged in them.
 */
async function readRange(
  client: ActingClient,
  repo: Repo,
  target: string,
): Promise<Range> {
  const listed = await listCommits(client, repo, target);
  let end = listed.length;
  for (let index = 1; index < listed.length; index += 1) {
    const statuses = await readOwnVerifyStatuses(client, repo, listed[index].sha);
    if (statuses.at(0)?.state === "success") {
      end = index;
      break;
    }
  }
  const commits = listed.slice(0, end);
  const merged = await readMergedPullRequests(
    client,
    repo,
    new Set(commits.map(({ sha }) => sha)),
    Math.min(...commits.map(({ committedAt }) => committedAt)),
  );
  const byMerge = issuesByMerge(merged);
  return {
    previous: listed.at(end)?.sha,
    commits: commits.length,
    pulls: merged.map(({ number }) => number).toSorted((a, b) => a - b),
    issues: byMerge.toSorted((a, b) => a - b),
    byMerge,
  };
}

/** `text` in a fence no run of backticks inside it can close. */
function quoted(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text.slice(0, messageLimit)}\n${fence}`;
}

/** The errors of an execution that could not be started, quoted. */
export const noteLines = ({ errors = [] }: Unstarted): string[] =>
  errors.map((error) => quoted(describeFailure(error)));

const errorLeads: Readonly<Record<string, string>> = {
  GITHUB_WRITE_REJECTED: "GitHub refused to start the workflow.",
  GITHUB_WRITE_UNCONFIRMED:
    "The start of the workflow could not be confirmed, so it is not taken as started.",
};

/** A host job's end, naming the job whose log holds the command's output (R4.59). */
function jobLines(failure: Extract<Failure, { kind: "job" }>): string[] {
  const { jobId, code, exit } = failure;
  const ended = exit === undefined ? "" : ` with exit code ${exit}`;
  return [
    `Run: job ${jobId}`,
    `The host job ended \`${code}\`${ended}.`,
    ...(code === "JOB_MEMORY_EXHAUSTED"
      ? ["The station's memory budget ran out and the system ended a process of the " +
          "job. Lower the station's concurrent jobs (`--jobs`) or raise its memory " +
          "budget (`--memory`) with `gh nibfin station add claude`."]
      : []),
    "The command's output is in that job's log on the host that ran it: " +
      `\`nibfin host log ${jobId}\`. The Nibfin Worker's job record names the host.`,
  ];
}

function happened({ failure, runUrl }: FailureReport): string[] {
  if (failure.kind === "job") {
    return jobLines(failure);
  }
  const run = runUrl === undefined ? [] : [`Run: ${runUrl}`];
  if (failure.kind === "run") {
    return [...run, `The run concluded \`${failure.conclusion ?? "unknown"}\`.`];
  }
  const code = String(codeOf(failure.error));
  const lead = failure.lead ?? errorLeads[code] ??
    "The verification job could not continue.";
  const temporary = temporaryCodes.has(code)
    ? ["This looks temporary (network or GitHub)."]
    : [];
  return [...run, lead, quoted(describeFailure(failure.error)), ...temporary];
}

const listOf = (numbers: readonly number[]) =>
  numbers.length === 0 ? ["- None found"] : numbers.map((number) => `- #${number}`);

function runLine({ stage, url, runId, headSha }: StageRun): string {
  const commit = headSha === undefined ? "an unread commit" : `\`${headSha}\``;
  return `- \`${stage}\`: ${url ?? `run ${runId}`} ran on ${commit}`;
}

function rangeLines(
  repo: Repo,
  target: string,
  range: Range | { error: unknown },
): string[] {
  const head = [`- Target: \`${target}\``];
  if ("error" in range) {
    return [
      ...head,
      "- The commits and merges of this round could not be read:",
      quoted(describeFailure(range.error)),
    ];
  }
  const { previous, commits, pulls, issues } = range;
  const base = `https://github.com/${repo.owner}/${repo.repo}/compare`;
  const since = previous === undefined
    ? [`- No verified commit was found in the ${commits} commits listed from it`]
    : [
        `- Previous verified commit: \`${previous}\``,
        `- Changes: ${base}/${previous}...${target}`,
      ];
  return [
    ...head,
    ...since,
    "",
    "Pull requests merged in this range:",
    ...listOf(pulls),
    "",
    "Issues merged in this range:",
    ...listOf(issues),
  ];
}

function bodyOf(
  repo: Repo,
  report: FailureReport,
  range: Range | { error: unknown },
): string {
  const { step, runs, target } = report;
  const form = step.workflow === undefined
    ? "command `run`"
    : `workflow \`${step.workflow}\``;
  return [
    `Verification failed at the \`${step.stage}\` stage (${form}).`,
    "",
    ...happened(report),
    ...report.executions,
    "",
    "Stage runs of this round:",
    ...(runs.length === 0 ? ["- None"] : runs.map(runLine)),
    "",
    "Commits of this round:",
    ...rangeLines(repo, target, range),
  ].join("\n");
}

/** The Issue's first Assignee; a number that names no Issue has none. */
async function firstAssignee(
  client: ActingClient,
  issue: IssueRef,
): Promise<string | undefined> {
  try {
    const record = await readIssueRecord(client, issue);
    return record.assignees.at(0)?.login;
  } catch (error) {
    // A branch can be named for a number that is no Issue; that must not stop the
    // request. Any other failure fails the job, so a redo chooses again.
    if (namesNoIssue(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Who the round's request is assigned to, as the Scope stage needs a first Assignee
 * (Proposal R3.66): the first Assignee of the Issue merged last in the range, else of
 * the one merged before it, and so on. When no Issue gives one, or the range is unread,
 * it is the repository's owner if that is a user; an organisation cannot be assigned.
 */
async function assigneeOf(
  client: ActingClient,
  repo: Repo,
  range: Range | { error: unknown },
): Promise<string | undefined> {
  for (const number of "error" in range ? [] : range.byMerge) {
    const login = await firstAssignee(client, { ...repo, number });
    if (login !== undefined) {
      return login;
    }
  }
  const owner = await readRepoOwner(client, repo);
  return owner.isUser ? owner.login : undefined;
}

/** Gives a created request its Assignee, then `request`, which sends it to Scope. */
async function completeRequest(
  client: ActingClient,
  issue: IssueRef,
  assignee: string | undefined,
): Promise<void> {
  if (assignee !== undefined) {
    await addAssignees(client, issue, [assignee]);
  }
  // The label comes last, so Scope never sees a request it cannot route.
  await setLabels(client, issue, { add: [nibfinLabels.request] });
}

/**
 * Reports the failed round once and returns the request's URL. A redo finds this
 * round's marker: in a request it created (and completes it) or in its own comment.
 * Otherwise the open `request` with the same title gets a comment, and without one a
 * new request is opened. An Issue of another round that has no `request` label is left
 * alone.
 */
export async function fileFailure(
  client: ActingClient,
  repo: Repo,
  report: FailureReport,
  log: (line: string) => void,
): Promise<string> {
  const key = `verify-${report.target}`;
  const marker = commentMarker(key);
  const title = requestTitle(report.step);
  const open = await listOpenIssuesTitled(client, repo, title);
  const range = await readRange(client, repo, report.target)
    .catch((error: unknown) => ({ error }));
  const refOf = (number: number) => ({ ...repo, number });

  const created = open.find(
    (issue) => issue.authorId === client.actor.id && issue.body.includes(marker),
  );
  if (created !== undefined) {
    const assignee = await assigneeOf(client, repo, range);
    await completeRequest(client, refOf(created.number), assignee);
    log(`This round already filed ${created.url}`);
    return created.url;
  }
  for (const issue of open) {
    if (await findMarkedComment(client, refOf(issue.number), key)) {
      log(`This round already commented on ${issue.url}`);
      return issue.url;
    }
  }

  const body = bodyOf(repo, report, range);
  const request = open
    .filter((issue) => issue.labels.includes(nibfinLabels.request))
    .toSorted((a, b) => b.number - a.number)
    .at(0);
  if (request !== undefined) {
    await upsertMarkedComment(client, refOf(request.number), key, body);
    log(`Commented on ${request.url}`);
    return request.url;
  }

  const assignee = await assigneeOf(client, repo, range);
  const unassigned = assignee === undefined
    ? "\n\nNo Assignee could be chosen: a member must assign this request."
    : "";
  const text = { title, body: `${marker}\n${body}${unassigned}` };
  const issue = await createIssue(client, repo, text);
  await completeRequest(client, issue.ref, assignee);
  log(`Opened ${issue.url}`);
  return issue.url;
}
