// Asks the installations a user reaches what each holds of that user, within one
// request's room, for the tools that decide the user's next step from it. An
// installation that could not be read is told as unread, never taken as holding nothing.
import { noAnswerCode } from "./bounded-forward.ts";
import { perPage } from "./github.ts";
import { maxInstallationPages, type UserInstallation } from "./github-user.ts";
import { quotaCode } from "./http.ts";
import { queueOf } from "./installation-object.ts";
import { ObjectQuota } from "./mcp-ask.ts";
import { maxStationAsks, type ToolContext } from "./mcp-tools.ts";
import { registrationsIn } from "./my-installations.ts";
import { OutOfRoom, subrequestLimit } from "./subrequests.ts";
import { type OpError, unread } from "./view-errors.ts";

/** The registrations of the user one installation holds, read. */
export interface Mine {
  repos: string[];
  hosts: string[];
}

/** What of the registrations was not read, of one account or of the whole list. */
type Unread = OpError & { account?: string };

export interface UserRegistrations {
  /** What each installation that was read holds, by its id. */
  mine: Map<number, Mine>;
  unread: Unread[];
  /** Every installation was listed and read. */
  allRead: boolean;
}

/** Whether GitHub's pages may not have held every installation of the user. */
export const listIsCut = (reached: readonly UserInstallation[]) =>
  reached.length >= maxInstallationPages * perPage;

/**
 * The registrations of the user in the installations `order`, asked in that order up to
 * the limit; one failing affects only that installation. A used-up quota ends the call.
 */
export async function userRegistrations(
  { env, origin, count, userId }: ToolContext,
  order: readonly UserInstallation[],
): Promise<UserRegistrations> {
  const mine = new Map<number, Mine>();
  const missed: Unread[] = [];
  const asked = order.slice(0, maxStationAsks);
  const ask = (id: number, request: Request) => {
    if (count.used >= subrequestLimit) {
      throw new OutOfRoom();
    }
    count.used += 1;
    return queueOf(env, id).fetch(request);
  };
  for (const installation of asked) {
    const account = installation.account.login;
    const lost = (error: OpError) => missed.push({ account, ...error });
    try {
      const found = await registrationsIn(origin, userId, [installation], ask);
      if (found instanceof Response) {
        // Only a used-up quota or an object that gave no answer in time is returned.
        const { code } = await found.clone().json() as { code: unknown };
        if (code === quotaCode) {
          throw new ObjectQuota(found);
        }
        lost({
          code: noAnswerCode,
          message: "The installation did not answer in time",
        });
      } else {
        mine.set(installation.id, found[0] ?? { repos: [], hosts: [] });
      }
    } catch (error) {
      if (error instanceof ObjectQuota) {
        throw error;
      }
      lost(unread(error));
    }
  }
  const notAsked = order.length - asked.length;
  if (notAsked > 0) {
    missed.push({
      code: "NOT_ASKED",
      message: `${notAsked} more installations were not asked about your registrations`,
    });
  }
  const cut = listIsCut(order);
  if (cut) {
    missed.push({
      code: "INSTALLATIONS_CUT",
      message: "Your installation list may be cut, so more may exist",
    });
  }
  return { mine, unread: missed, allRead: !cut && mine.size === order.length };
}
