// Keeps a Job from writing to an Issue that someone else closed while it ran
// (Proposal R4.64).
import type { ActingClient } from "./client.ts";
import { isUnknownOutcome } from "./errors.ts";
import { readIssueRecord } from "./issue-query.ts";
import { isIssueClosed } from "./issue-state.ts";
import { freshReads, isWriteRoute, shareReadCache } from "./read-cache.ts";
import { formatIssue, type IssueRef } from "./repo.ts";

/**
 * The Job's Issue was closed while the Job ran, so nothing more is written to it.
 * `cause` is the error this one replaced as the Job's result, when there was one.
 */
export class IssueClosedError extends Error {
  readonly code = "ISSUE_CLOSED";
  readonly issue: IssueRef;

  constructor(issue: IssueRef, cause?: unknown) {
    super(
      `${formatIssue(issue)} was closed while the Job ran, so nothing more is ` +
        "written to it",
      cause === undefined ? undefined : { cause },
    );
    this.name = "IssueClosedError";
    this.issue = issue;
  }
}

/** What a guarded client offers beyond refusing writes. */
export interface IssueGuard {
  /**
   * For a caller that just read the Issue's state and would end quietly: throws
   * `IssueClosedError` when it is closed and someone else closed it during the Job.
   */
  stopIfClosed(state: string): void;
}

export interface GuardOptions {
  /**
   * Writes that create an Issue or name another one pass: the Scope stage publishes
   * Issues besides its request.
   */
  ownIssueOnly?: boolean;
}

type Send = (route: unknown, parameters?: unknown) => Promise<unknown>;

interface Parameters {
  owner?: string;
  repo?: string;
  issue_number?: number;
  state?: string;
}

const createIssueRoute = "POST /repos/{owner}/{repo}/issues";
const updateIssueRoute = "PATCH /repos/{owner}/{repo}/issues/{issue_number}";

/** Whether the request's parameters name `issue`; names are compared without case. */
function names(parameters: Parameters, issue: IssueRef): boolean {
  return (
    parameters.issue_number === issue.number &&
    parameters.owner?.toLowerCase() === issue.owner.toLowerCase() &&
    parameters.repo?.toLowerCase() === issue.repo.toLowerCase()
  );
}

function writesElsewhere(
  route: unknown,
  parameters: Parameters,
  issue: IssueRef,
): boolean {
  if (route === createIssueRoute) {
    return true;
  }
  return parameters.issue_number !== undefined && !names(parameters, issue);
}

/**
 * Wraps `client` for a Job of `issue`. The Issue record read here is the Job's start:
 * when the Issue is already closed then, the Job is one that runs on a closed Issue,
 * and nothing is refused. Otherwise every write request first reads the Issue's state
 * from GitHub and, when it is closed, throws `IssueClosedError` without sending; a
 * state that cannot be read sends nothing either. The Job's own close of the Issue
 * ends the guard, so what follows it is written as usual.
 */
export async function guardIssue(
  client: ActingClient,
  issue: IssueRef,
  options: GuardOptions = {},
): Promise<ActingClient> {
  let active = (await readIssueRecord(client, issue)).state === "open";
  const send = client.request as unknown as Send;
  const guarded: Send = async (route, parameters) => {
    const given = (parameters ?? {}) as Parameters;
    const passes =
      !active ||
      !isWriteRoute(route, given) ||
      (options.ownIssueOnly === true && writesElsewhere(route, given, issue));
    if (passes) {
      return send(route, parameters);
    }
    freshReads(client);
    if (await isIssueClosed(client, issue)) {
      throw new IssueClosedError(issue);
    }
    const ownClose =
      route === updateIssueRoute && given.state === "closed" && names(given, issue);
    if (!ownClose) {
      return send(route, parameters);
    }
    // Off before the request goes out: its outcome may be unknown, and from then on a
    // closed Issue may be this Job's own doing.
    active = false;
    try {
      return await send(route, parameters);
    } catch (error) {
      // GitHub refused the close, so it is not the Job's.
      active = !isUnknownOutcome(error);
      throw error;
    }
  };
  const request = Object.assign(
    (route: unknown, parameters?: unknown) => guarded(route, parameters),
    client.request,
  ) as ActingClient["request"];
  const issueGuard: IssueGuard = {
    stopIfClosed(state) {
      if (active && state === "closed") {
        throw new IssueClosedError(issue);
      }
    },
  };
  return shareReadCache(
    {
      actor: client.actor,
      paginate: client.paginate,
      request,
      issueGuard,
      ...(client.ownAuthors === undefined ? {} : { ownAuthors: client.ownAuthors }),
      ...(client.cd === undefined ? {} : { cd: client.cd }),
    },
    client,
  );
}

/**
 * Runs `run`, a write that reports `original`. When the Issue was closed meanwhile,
 * the `IssueClosedError` carries `original`, so the Job log keeps it.
 */
export async function reporting<T>(
  original: unknown,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof IssueClosedError) {
      throw new IssueClosedError(error.issue, original);
    }
    throw error;
  }
}
