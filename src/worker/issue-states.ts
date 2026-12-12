// The current state of the Issues that job records name, for the stations view
// (Proposal R14.21), read with the signed-in user's own GitHub token (R14.1). Only the
// Issues of those records are read (R2.15), and nothing read is stored (R2.12). One
// GraphQL call reads many Issues of a repository; REST would take one call for each.
import { call, type GitHubDeps, record, textOf, unavailable } from "./github.ts";
import { answered } from "./issue-search.ts";
import { OutOfRoom } from "./subrequests.ts";
import { type OpError, outOfRoom, unread } from "./view-errors.ts";

/** The most Issues one GraphQL call asks, to keep the query small. */
const batchSize = 100;
/** The most GraphQL calls of one view; further Issues are not read. */
const maxBatches = 10;

/** The fields a record of an Issue job gets: its state, or why it was not read. */
export interface IssueStateFields {
  issueState?: "open" | "closed";
  /** For a closed Issue, GitHub's reason in lower case, or null when it gives none. */
  issueStateReason?: string | null;
  issueStateError?: OpError;
}

interface Named {
  repo: string;
  /** Absent for a job that is not about an Issue. */
  issue?: number;
}

interface Asked {
  repo: string;
  number: number;
  /** Its place among the Issues, those of newer records first. */
  at: number;
}

const keyOf = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

/** The distinct Issues of `records` by repository, each batch for one call. */
function batchesOf(records: readonly Named[]): Asked[][] {
  const issues = new Map<string, Asked>();
  for (const { repo, issue } of records) {
    if (issue !== undefined && !issues.has(keyOf(repo, issue))) {
      issues.set(keyOf(repo, issue), { repo, number: issue, at: issues.size });
    }
  }
  const byRepo = Map.groupBy(issues.values(), ({ repo }) => repo.toLowerCase());
  return [...byRepo.values()]
    .flatMap((asked) =>
      Array.from({ length: Math.ceil(asked.length / batchSize) }, (_, i) =>
        asked.slice(i * batchSize, (i + 1) * batchSize)))
    .sort((a, b) => a[0].at - b[0].at);
}

function statesRequest(batch: readonly Asked[]) {
  const [owner, name] = batch[0].repo.split("/");
  const variables: Record<string, string | number> = { owner, name };
  const declared = ["$owner: String!", "$name: String!"];
  const asked = batch.map(({ number }, i) => {
    variables[`number${i}`] = number;
    declared.push(`$number${i}: Int!`);
    return `i${i}: issue(number: $number${i}) { state stateReason }`;
  });
  const query = `query(${declared.join(", ")}) {
    repository(owner: $owner, name: $name) {
      ${asked.join("\n")}
    }
  }`;
  return { query, variables };
}

const notFound: OpError = {
  code: "ISSUE_NOT_FOUND",
  message: "There is no such Issue, or you cannot see it",
};

const noState: OpError = {
  code: "GITHUB_UNAVAILABLE",
  message: "GitHub returned no Issue state",
};

function stateOf(issue: unknown): IssueStateFields {
  if (typeof issue !== "object" || issue === null) {
    return { issueStateError: notFound };
  }
  const { state, stateReason } = record(issue);
  if (state === "OPEN") {
    return { issueState: "open" };
  }
  if (state !== "CLOSED") {
    return { issueStateError: noState };
  }
  const reason = textOf(stateReason).toLowerCase();
  return { issueState: "closed", issueStateReason: reason || null };
}

/** The states of one batch's Issues, in their order. A failure marks only these. */
async function batchStates(
  deps: GitHubDeps,
  token: string,
  batch: readonly Asked[],
): Promise<IssueStateFields[]> {
  let body: unknown;
  try {
    const post = { method: "POST", path: "/graphql", auth: token, answered };
    body = (await call(deps, { ...post, body: statesRequest(batch) })).data;
  } catch (error) {
    const issueStateError = error instanceof OutOfRoom
      ? outOfRoom
      : unread(unavailable("Reading the Issue states", error));
    return batch.map(() => ({ issueStateError }));
  }
  const repository = record(record(record(body).data).repository);
  return batch.map((_, i) => stateOf(repository[`i${i}`]));
}

/**
 * `records`, newest first, with each one that names an Issue given that Issue's state.
 * The calls run together, so a failing repository delays the view by the retries of
 * one call only.
 */
export async function withIssueStates<T extends Named>(
  deps: GitHubDeps,
  token: string,
  records: readonly T[],
): Promise<(T & IssueStateFields)[]> {
  const batches = batchesOf(records);
  const read = await Promise.all(batches.map(async (batch, at) => {
    const states = at < maxBatches
      ? await batchStates(deps, token, batch)
      : batch.map(() => ({ issueStateError: outOfRoom }));
    return batch.map(({ repo, number }, i) =>
      [keyOf(repo, number), states[i]] as const);
  }));
  const states = new Map(read.flat());
  return records.map((item) => item.issue === undefined
    ? item
    : { ...item, ...states.get(keyOf(item.repo, item.issue)) });
}
