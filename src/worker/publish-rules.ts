// Whether the rule ids the `Proposal rules:` lines of a manifest name are in the
// Proposal of the project of each Issue's repository (Proposal R3.74), read with the
// signed-in user's token from the installation's object. A Proposal that cannot be read
// refuses nothing: the answer then says which ids were not checked, and why.
import { readRulesLine, rulesLineProblem } from "../github/rules-line.ts";
import { WorkerError } from "./http.ts";
import { askInstallation } from "./installation-object.ts";
import type { PlannedIssue } from "./publish-manifest.ts";
import type { Reader } from "./publish-read.ts";
import { OutOfRoom, subrequestLimit } from "./subrequests.ts";

/** Where a repository is: its App installation and its GitHub id. */
export interface RepositoryPlace {
  installation: number;
  id: number | undefined;
}

interface Project {
  id: string;
  latest: number;
  repos: Array<{ id: number }>;
}

interface RulesPage {
  version: number;
  rules: Array<{ id: string; deleted: boolean }>;
  next?: string;
}

export interface RuleCheck {
  reasons: Array<{ code: string; message: string }>;
  notes: string[];
}

/** One call of an installation's object, which is a subrequest of this invocation. */
async function ask(
  reader: Reader,
  installation: number,
  path: string,
  method?: string,
  body?: object,
): Promise<unknown> {
  if (reader.count.used >= subrequestLimit) {
    throw new OutOfRoom();
  }
  reader.count.used += 1;
  const { env, origin, token } = reader;
  return askInstallation(env, origin, installation, token, path, method, body);
}

/** The reason a read of the Proposal failed; other failures are thrown. */
function unreadable(error: unknown): string {
  if (error instanceof WorkerError && error.code !== "USER_TOKEN_INVALID") {
    return `the Proposal could not be read (${error.code})`;
  }
  throw error;
}

/** The named rules of a project's latest version, page by page. */
async function readRules(
  reader: Reader,
  installation: number,
  project: string,
  ids: readonly string[],
) {
  const known = new Map<string, { deleted: boolean }>();
  const path = `/projects/${project}/read`;
  let version = 0;
  let cursor: string | undefined;
  do {
    const body = cursor === undefined ? { ids } : { ids, cursor };
    const page = await ask(reader, installation, path, "POST", body) as RulesPage;
    for (const { id, deleted } of page.rules) {
      known.set(id, { deleted });
    }
    version = page.version;
    cursor = page.next;
  } while (cursor !== undefined);
  return { known, version };
}

/**
 * Checks the ids of the well-formed lines of `entries`, repository by repository;
 * `places` has each repository that has the App, by its lowercase name.
 */
export async function checkRuleIds(
  reader: Reader,
  entries: readonly PlannedIssue[],
  places: ReadonlyMap<string, RepositoryPlace>,
): Promise<RuleCheck> {
  const result: RuleCheck = { reasons: [], notes: [] };
  const groups = new Map<string, Array<{ entry: PlannedIssue; ids: string[] }>>();
  for (const entry of entries) {
    const line = readRulesLine(entry.body);
    if (line.kind === "ok" && line.ids.length > 0) {
      const repository = entry.repository.toLowerCase();
      const group = groups.get(repository) ?? [];
      group.push({ entry, ids: line.ids });
      groups.set(repository, group);
    }
  }
  const projects = new Map<number, Project[] | string>();
  for (const [repository, group] of groups) {
    const place = places.get(repository);
    // A repository without the App is refused already.
    if (place === undefined) {
      continue;
    }
    const { installation, id } = place;
    const name = group[0].entry.repository;
    const unchecked = (why: string) => {
      const keys = group.map(({ entry }) => entry.key).join(", ");
      result.notes.push(
        `Proposal rule ids of ${keys} in ${name} were not checked: ${why}`);
    };
    let found = projects.get(installation);
    if (found === undefined) {
      try {
        const answer = await ask(reader, installation, "/projects");
        found = (answer as { projects: Project[] }).projects;
      } catch (error) {
        found = unreadable(error);
      }
      projects.set(installation, found);
    }
    if (typeof found === "string") {
      unchecked(found);
      continue;
    }
    const project = found.find(({ repos }) => repos.some((repo) => repo.id === id));
    if (project === undefined) {
      unchecked(`${name} belongs to no Nibfin project you can read`);
      continue;
    }
    if (project.latest === 0) {
      unchecked(`the project of ${name} has no Proposal yet`);
      continue;
    }
    const ids = [...new Set(group.flatMap((item) => item.ids))];
    try {
      const { known, version } =
        await readRules(reader, installation, project.id, ids);
      for (const { entry } of group) {
        const proposal = `the Proposal (version ${version})`;
        const problem = rulesLineProblem(entry.body, known, proposal);
        if (problem !== undefined) {
          const message = `${entry.key}: ${problem}`;
          result.reasons.push({ code: "RULE_UNKNOWN", message });
        }
      }
    } catch (error) {
      unchecked(unreadable(error));
    }
  }
  return result;
}
