import type { ActingClient } from "./client.ts";
import { read } from "./errors.ts";
import { formatIssue, type IssueRef } from "./repo.ts";

/**
 * Who made the assignment of one user that is now in force: the assigner's user id, or
 * what the events lack to say it.
 */
export type Assigner = number | "no-event" | "no-assigner";

/** The fields of an `assigned` event; REST's event type does not declare them. */
interface AssignedEvent {
  id: number;
  created_at: string;
  assignee?: { id?: number } | null;
  assigner?: { id?: number } | null;
}

/** True when `a` happened after `b`; the higher event id breaks a tie in time. */
function later(a: AssignedEvent, b: AssignedEvent): boolean {
  const difference = Date.parse(a.created_at) - Date.parse(b.created_at);
  return difference > 0 || (difference === 0 && a.id > b.id);
}

/**
 * Who assigned the user `assignee` (a user id) to `issue` the last time: the `assigner`
 * of the latest `assigned` event for that user among all the Issue's events
 * (`GET /repos/{owner}/{repo}/issues/{issue_number}/events`, every page). The event's
 * `actor` is not who assigned: GitHub can name the person assigned there.
 */
export async function readAssigner(
  client: ActingClient,
  issue: IssueRef,
  assignee: number,
): Promise<Assigner> {
  const events = await read(`list events of ${formatIssue(issue)}`, () =>
    client.paginate("GET /repos/{owner}/{repo}/issues/{issue_number}/events", {
      owner: issue.owner,
      repo: issue.repo,
      issue_number: issue.number,
      per_page: 100,
    }),
  );
  let latest: AssignedEvent | undefined;
  for (const item of events) {
    const event = item as unknown as AssignedEvent;
    if (item.event !== "assigned" || event.assignee?.id !== assignee) {
      continue;
    }
    if (latest === undefined || later(event, latest)) {
      latest = event;
    }
  }
  if (latest === undefined) {
    return "no-event";
  }
  return latest.assigner?.id ?? "no-assigner";
}

/** What tells where an Issue came from and whose it is. */
export interface IssueOrigin {
  /** The author's user id; `null` for a deleted account. */
  author: number | null;
  /** `""` when the Issue has no description. */
  body: string;
  labels: string[];
  /** The Assignees' user ids. */
  assignees: number[];
  /** REST answers this endpoint for pull requests too. */
  pullRequest: boolean;
}

/** One Issue's origin facts, by `GET /repos/{owner}/{repo}/issues/{issue_number}`. */
export async function readIssueOrigin(
  client: ActingClient,
  issue: IssueRef,
): Promise<IssueOrigin> {
  const { data } = await read(`read ${formatIssue(issue)}`, () =>
    client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
      owner: issue.owner,
      repo: issue.repo,
      issue_number: issue.number,
    }),
  );
  return {
    author: data.user ? Number(data.user.id) : null,
    body: data.body ?? "",
    labels: data.labels.map((label) =>
      typeof label === "string" ? label : (label.name ?? ""),
    ),
    assignees: (data.assignees ?? []).map((user) => Number(user.id)),
    pullRequest: data.pull_request !== undefined,
  };
}
