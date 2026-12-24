// What the Worker does with projects and their Proposals (Proposal R14.5–R14.9,
// R14.12). Each function checks the caller against GitHub first (`access.ts`) and then,
// for a change, reads the project again under the lock, so that the check holds for
// the repositories the project has when it is written. A preview of a change runs the
// same checks and writes nothing. Each new version of a Proposal is then announced to
// those repositories (`announce.ts`). `routes.ts` exposes these functions, and the MCP
// tools call those routes. The one exception is `jobProposal`, which a host's job
// reads through its own route and which checks no user.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { Config } from "../config.ts";
import type { GitHubDeps } from "../github.ts";
import { isQuotaError, WorkerError } from "../http.ts";
import { adminOf, caller, mayRead, mayWrite, type Reach } from "./access.ts";
import type { Subrequests } from "../subrequests.ts";
import { announce, counted } from "./announce.ts";
import {
  type Impact,
  impactNeeded,
  impactOf,
  impactPage,
  judgeImpact,
  type Judgement,
  refusals,
} from "./impact.ts";
import { exportMarkdown, parseMarkdown } from "./markdown.ts";
import {
  applyBatch,
  byteLength,
  checkStructure,
  checkTransition,
  type Difference,
  diffProposals,
  type Edit,
  limits,
  type Lines,
  type Proposal,
  type RuleBlock,
} from "./model.ts";
import {
  diffTexts,
  type DiffText,
  matchesOf,
  parseCursor,
  type RulePlace,
  rulesIn,
} from "./pages.ts";
import {
  allProjects,
  type Editor,
  locked,
  type Project,
  projectOfRepo,
  readImpact as storedImpact,
  readProject,
  readVersion,
  type Version,
  versionPage,
  writeDetached,
  writeProject,
  type ProjectRepo,
  writeVersion,
} from "./store.ts";

export { exportMarkdown };
export type { Difference, Edit, Project, Proposal, Version };

/**
 * The current Proposal of the project that holds the repository with this GitHub id,
 * as its markdown export; undefined without such a project or before its first
 * version. It asks nothing of a user: the caller has checked that the host asking
 * runs a job of that repository (Proposal R14.10).
 */
export async function jobProposal(storage: DurableObjectStorage, repoId: number) {
  const holder = await projectOfRepo(storage, repoId);
  const project = holder === undefined
    ? undefined
    : await readProject(storage, holder);
  if (project === undefined || project.latest === 0) {
    return undefined;
  }
  const { id, name, latest } = project;
  const markdown = exportMarkdown(await readVersion(storage, project, latest));
  return { project: { id, name }, version: latest, markdown };
}

/**
 * What every call needs: the installation's object and the caller's user token, and
 * for the announcement of a new version the App's settings, a way to run work after
 * the answer and the invocation's count of subrequests.
 */
export interface ProposalContext {
  storage: DurableObjectStorage;
  deps: GitHubDeps;
  installation: number;
  token: string | undefined;
  config: Config;
  /** Keeps `work`, which never rejects, running after the caller has its answer. */
  later: (work: Promise<unknown>) => void;
  /**
   * One per invocation, holding the subrequests already made in it. A write is to be
   * called only while `used` is at most 22, so that its access checks, up to 28
   * requests that nothing caps, stay within the limit of 50.
   */
  requests: Subrequests;
}

export function invalid(reasons: string[]): WorkerError {
  const message = "The Proposal was not written";
  return new WorkerError(422, "PROPOSAL_INVALID", message, { reasons });
}

function projectName(name: string): string {
  if (name.trim() === "" || name.length > limits.nameLength || /[\r\n]/.test(name)) {
    const message = `A project name is one line of 1–${limits.nameLength} characters`;
    throw new WorkerError(422, "PROJECT_NAME_INVALID", message);
  }
  return name;
}

async function existing(storage: DurableObjectStorage, id: string): Promise<Project> {
  const project = await readProject(storage, id);
  if (project === undefined) {
    throw new WorkerError(404, "PROJECT_UNKNOWN", "There is no such project");
  }
  return project;
}

/** The project read again under the lock; only the installation's removal drops one. */
export async function current(
  storage: DurableObjectStorage,
  id: string,
): Promise<Project> {
  const project = await readProject(storage, id);
  if (project === undefined) {
    const message = "The App has no such installation";
    throw new WorkerError(404, "INSTALLATION_UNKNOWN", message);
  }
  return project;
}

function repoTaken(repo: string): WorkerError {
  const message = `${repo} is already in a project`;
  return new WorkerError(409, "REPO_IN_PROJECT", message);
}

/**
 * The caller and what they reach of the project and of the repository `repo`, if one
 * is asked about.
 */
export async function against(context: ProposalContext, id: string, repo?: string) {
  const { storage, deps, installation, token } = context;
  const { user, reach } = await caller(deps, installation, token);
  const project = await existing(storage, id);
  const asked = project.repos.map((item) => item.id);
  const found: Reach = await reach(repo === undefined ? asked : [repo, ...asked]);
  return { user, project, found };
}

export async function createProject(
  context: ProposalContext,
  name: string,
  repo: string,
  preview = false,
): Promise<Project> {
  const { storage, deps, installation, token } = context;
  const { user, reach } = await caller(deps, installation, token);
  const title = projectName(name);
  const { id, fullName } = adminOf(await reach([repo]), repo);
  return locked(storage, async () => {
    if ((await projectOfRepo(storage, id)) !== undefined) {
      throw repoTaken(fullName);
    }
    if ((await allProjects(storage)).length >= limits.projects) {
      const message = `The installation has the limit of ${limits.projects} projects`;
      throw new WorkerError(409, "PROJECTS_LIMIT", message);
    }
    const project: Project = {
      id: crypto.randomUUID(),
      name: title,
      repos: [{ id, name: fullName }],
      createdBy: user.login,
      at: deps.now(),
      latest: 0,
    };
    if (!preview) {
      await writeProject(storage, project, id);
    }
    return project;
  });
}

export async function renameProject(
  context: ProposalContext,
  id: string,
  name: string,
  preview = false,
): Promise<Project> {
  const { found } = await against(context, id);
  const title = projectName(name);
  return locked(context.storage, async () => {
    const project = await current(context.storage, id);
    mayWrite(found, project);
    const renamed = { ...project, name: title };
    if (!preview) {
      await writeProject(context.storage, renamed);
    }
    return renamed;
  });
}

/** Needs admin of `repo` and write on the project through a repository it has. */
export async function attachRepo(
  context: ProposalContext,
  id: string,
  repo: string,
  preview = false,
): Promise<Project & { repo: ProjectRepo; unchanged?: true }> {
  const { found } = await against(context, id, repo);
  const added = adminOf(found, repo);
  return locked(context.storage, async () => {
    const project = await current(context.storage, id);
    mayWrite(found, project);
    const holder = await projectOfRepo(context.storage, added.id);
    if (holder === id) {
      const same = { id: added.id, name: added.fullName };
      return { ...project, repo: same, unchanged: true };
    }
    if (holder !== undefined) {
      throw repoTaken(added.fullName);
    }
    if (project.repos.length >= limits.repos) {
      const message = `A project holds at most ${limits.repos} repositories`;
      throw new WorkerError(409, "PROJECT_REPOS_LIMIT", message);
    }
    const repos = [...project.repos, { id: added.id, name: added.fullName }];
    const grown = { ...project, repos };
    if (!preview) {
      await writeProject(context.storage, grown, added.id);
    }
    return { ...grown, repo: { id: added.id, name: added.fullName } };
  });
}

export async function detachRepo(
  context: ProposalContext,
  id: string,
  repo: string,
  preview = false,
): Promise<Project & { repo: ProjectRepo; unchanged?: true }> {
  const { found } = await against(context, id, repo);
  const gone = adminOf(found, repo);
  const asked = { id: gone.id, name: gone.fullName };
  return locked(context.storage, async () => {
    const project = await current(context.storage, id);
    if (!project.repos.some((item) => item.id === gone.id)) {
      return { ...project, repo: asked, unchanged: true };
    }
    if (project.repos.length === 1) {
      const message = "A project keeps at least one repository";
      throw new WorkerError(409, "PROJECT_LAST_REPO", message);
    }
    if (!preview) {
      await writeDetached(context.storage, project, gone.id);
    }
    const repos = project.repos.filter((item) => item.id !== gone.id);
    return { ...project, repos, repo: asked };
  });
}

/** The projects of which the user has explicit access to a repository. */
export async function listProjects(context: ProposalContext): Promise<Project[]> {
  const { storage, deps, installation, token } = context;
  const { reach } = await caller(deps, installation, token);
  const projects = await allProjects(storage);
  const ids = projects.flatMap(({ repos }) => repos.map(({ id }) => id));
  if (ids.length === 0) {
    return [];
  }
  const found = await reach(ids);
  const readable = projects.filter(({ repos }) =>
    repos.some(({ id }) => found.found.has(id)));
  if (readable.length === 0 && !found.complete) {
    // Refuses with the reason that the list could not be read.
    mayRead(found, projects[0]);
  }
  return readable;
}

/**
 * What the Proposal of a repository's project says of some rule ids: those of them
 * the latest version holds, or why none could be checked.
 */
export type RuleState = { repo: number } & (
  | { version: number; rules: Array<{ id: string; deleted: boolean }> }
  | { unchecked: "project" | "version" }
  | { failed: string });

/** The code of a failed read; a refused token and a used up quota are thrown. */
function failedCode(error: unknown): string {
  const refused = error instanceof WorkerError && error.code === "USER_TOKEN_INVALID";
  if (refused || isQuotaError(error)) {
    throw error;
  }
  return error instanceof WorkerError ? error.code : "WORKER_FAILED";
}

/**
 * The asked rules of each repository, by its GitHub id, in the projects the user can
 * read. It checks the user once for all of them, and a failed read refuses nothing.
 */
export async function ruleStates(
  context: ProposalContext,
  asked: ReadonlyArray<{ repo: number; ids: readonly string[] }>,
): Promise<RuleState[]> {
  let projects: Project[];
  try {
    projects = await listProjects(context);
  } catch (error) {
    const failed = failedCode(error);
    return asked.map(({ repo }) => ({ repo, failed }));
  }
  return Promise.all(asked.map(async ({ repo, ids }): Promise<RuleState> => {
    const project = projects.find(({ repos }) => repos.some(({ id }) => id === repo));
    if (project === undefined) {
      return { repo, unchecked: "project" };
    }
    if (project.latest === 0) {
      return { repo, unchecked: "version" };
    }
    try {
      const proposal = await readVersion(context.storage, project, project.latest);
      const rules = rulesIn(proposal, ids).rules
        .map(({ id, deleted }) => ({ id, deleted }));
      return { repo, version: project.latest, rules };
    } catch (error) {
      return { repo, failed: failedCode(error) };
    }
  }));
}

async function readable(context: ProposalContext, id: string): Promise<Project> {
  const { project, found } = await against(context, id);
  mayRead(found, project);
  return project;
}

export async function readProposal(
  context: ProposalContext,
  id: string,
  version?: number,
): Promise<Proposal & { version: number }> {
  const project = await readable(context, id);
  const n = version ?? project.latest;
  return { version: n, ...(await readVersion(context.storage, project, n)) };
}

export async function listVersions(
  context: ProposalContext,
  id: string,
  from = 1,
): Promise<{ versions: Version[]; next?: number }> {
  return versionPage(context.storage, await readable(context, id), from);
}

/**
 * What version `n` recorded of its impact, one page of its entries from the place the
 * `cursor` of an earlier page names.
 */
export async function readImpact(
  context: ProposalContext,
  id: string,
  n: number,
  cursor?: string,
) {
  const project = await readable(context, id);
  const start = cursor === undefined ? 0 : parseCursor(cursor, n).item;
  const { impact, stored } = await storedImpact(context.storage, project, n);
  return {
    version: n,
    impact,
    ...(stored === undefined ? {} : impactPage(stored, n, start)),
  };
}

export async function diffVersions(
  context: ProposalContext,
  id: string,
  from: number,
  to: number,
): Promise<Difference & { texts: DiffText[]; texts_complete: boolean }> {
  const project = await readable(context, id);
  const before = await readVersion(context.storage, project, from);
  const after = await readVersion(context.storage, project, to);
  const difference = diffProposals(before, after);
  return { ...difference, ...diffTexts(before, after, difference) };
}

/** The rules whose text holds `query`, whatever its case, deleted ones included. */
export async function searchRules(
  context: ProposalContext,
  id: string,
  query: string,
  version?: number,
): Promise<{ version: number; matches: RulePlace[] }> {
  const found = await readProposal(context, id, version);
  return { version: found.version, matches: matchesOf(found, query) };
}

interface Changed {
  next: Proposal;
  reasons: string[];
  lines?: Lines;
}

type Change = (latest: Proposal) => Changed | Promise<Changed>;

/** The caller, the project and what they reach of it, as GitHub was asked. */
type Asked = Awaited<ReturnType<typeof against>>;

/** Refuses a change made from another version than the latest one. */
export function atBase(project: Project, base: number): void {
  if (base !== project.latest) {
    const message = `The latest version is ${project.latest}, not ${base}`;
    throw new WorkerError(409, "PROPOSAL_VERSION_CONFLICT", message);
  }
}

/** A change that passed every check, and what writing it needs. */
interface Checked {
  project: Project;
  next: Proposal;
  difference: Difference;
  by: Editor;
}

/**
 * What `change` makes of the latest version, if `base` is still the latest one and the
 * result passes every check. The caller holds the lock.
 */
export async function judged(
  storage: DurableObjectStorage,
  id: string,
  { user, found }: Asked,
  base: number,
  change: Change,
): Promise<Checked> {
  const project = await current(storage, id);
  mayWrite(found, project);
  atBase(project, base);
  const latest = await readVersion(storage, project, project.latest);
  const { next, reasons, lines } = await change(latest);
  const structure = checkStructure(next, lines);
  const previous = project.latest === 0 ? undefined : latest;
  // Joined as lists: a large file can have more reasons than one call takes arguments.
  const refusals = [
    ...reasons,
    ...structure,
    ...checkTransition(previous, next, lines),
  ];
  // Only a well-formed Proposal can be rendered and measured.
  if (structure.length === 0 &&
      byteLength(exportMarkdown(next)) > limits.exportBytes) {
    refusals.push(`the export is larger than the ${limits.exportBytes} byte limit`);
  }
  if (refusals.length > 0) {
    throw invalid(refusals);
  }
  const by: Editor = { id: user.id, login: user.login };
  return { project, next, difference: diffProposals(latest, next), by };
}

/**
 * Hands `done` the change that passed every check. A write and its preview differ only
 * in `done`, which runs under the lock.
 */
async function checked<T>(
  context: ProposalContext,
  id: string,
  base: number,
  change: Change,
  done: (result: Checked) => T | Promise<T>,
): Promise<T> {
  const { storage } = context;
  const asked = await against(context, id);
  return locked(storage, async () =>
    done(await judged(storage, id, asked, base, change)));
}

/**
 * Writes the checked change as one new version, which is announced after the answer;
 * otherwise nothing is written. With `asked`, a change that needs an impact must be
 * given one that answers every pair, else the write is refused with every reason, and
 * the impact is stored with the version. An impact given where none is needed is
 * ignored. An import asks for none: it only goes into an empty project.
 */
async function writeWith(
  context: ProposalContext,
  id: string,
  base: number,
  change: Change,
  asked?: { given: unknown },
): Promise<{ version: Version; recorded: Impact | null }> {
  const { storage, config, installation, requests } = context;
  const deps = counted(context.deps, requests);
  const written = await checked({ ...context, deps }, id, base, change,
    async ({ project, next, difference, by }) => {
      // The project as read under the lock: its repositories are those of this write.
      let recorded: Impact | undefined;
      if (asked !== undefined && impactNeeded(project, difference)) {
        const judgement = judgeImpact(asked.given, difference, project.repos);
        if (!judgement.complete) {
          throw invalid(refusals(judgement));
        }
        recorded = impactOf(judgement, project.repos);
      }
      const now = deps.now();
      const version =
        await writeVersion(storage, project, next, difference, by, now, recorded);
      return { project, version, recorded: recorded ?? null };
    });
  const target = { storage, deps, config, installation, requests };
  context.later(announce(target, written.project, written.version));
  return { version: written.version, recorded: written.recorded };
}

export async function write(
  context: ProposalContext,
  id: string,
  base: number,
  change: Change,
): Promise<Version> {
  return (await writeWith(context, id, base, change)).version;
}

function batch(edits: readonly Edit[]): Change {
  if (edits.length === 0 || edits.length > limits.edits) {
    throw invalid([`a batch holds 1–${limits.edits} edits`]);
  }
  return (latest) => applyBatch(latest, edits);
}

export async function applyEdits(
  context: ProposalContext,
  id: string,
  base: number,
  edits: readonly Edit[],
  impact?: unknown,
): Promise<Version & { recorded: Impact | null }> {
  const { version, recorded } =
    await writeWith(context, id, base, batch(edits), { given: impact });
  return { ...version, recorded };
}

/** What a preview says of the impact of its batch. */
export type ImpactPreview = { needed: false } | ({ needed: true } & Judgement);

/** What `applyEdits` would write, and the rules it would add, change or delete. */
export async function previewEdits(
  context: ProposalContext,
  id: string,
  base: number,
  edits: readonly Edit[],
  impact?: unknown,
): Promise<Difference & {
  base: number;
  rules: Array<Omit<RuleBlock, "kind">>;
  impact: ImpactPreview;
}> {
  return checked(context, id, base, batch(edits), ({ project, next, difference }) => {
    const { added, changed, deleted } = difference;
    const { rules } = rulesIn(next, [...added, ...changed, ...deleted]);
    const judged: ImpactPreview = impactNeeded(project, difference)
      ? { needed: true, ...judgeImpact(impact, difference, project.repos) }
      : { needed: false };
    return { base, ...difference, rules, impact: judged };
  });
}

/** The reason that refuses a file over the size limit. */
export const tooLarge = `the file is larger than the ${limits.exportBytes} byte limit`;

/** The change an imported file makes, refused before parsing when it is too large. */
export function imported(text: string): Change {
  if (byteLength(text) > limits.exportBytes) {
    throw invalid([tooLarge]);
  }
  return () => {
    const { proposal, lines, errors } = parseMarkdown(text);
    return { next: proposal, reasons: errors, lines };
  };
}

/** Replaces the Proposal with what an export holds, as one version (R14.12). */
export async function importMarkdown(
  context: ProposalContext,
  id: string,
  base: number,
  text: string,
): Promise<Version> {
  return write(context, id, base, imported(text));
}

/** What an import would write, counted. */
export interface ImportCheck {
  latest: number;
  added: string[];
  sections: number;
  rules: number;
  deleted: number;
}

/** Runs every check of `importMarkdown` and writes nothing. */
export async function checkImport(
  context: ProposalContext,
  id: string,
  base: number,
  text: string,
): Promise<ImportCheck> {
  return checked(context, id, base, imported(text), importCounts);
}

/** The counts of a checked import. */
export function importCounts({ project, next, difference }: Checked): ImportCheck {
  const rules = next.sections.flatMap(({ blocks }) =>
    blocks.filter((block) => block.kind === "rule"));
  return {
    latest: project.latest,
    added: difference.added,
    sections: next.sections.length,
    rules: rules.length,
    deleted: rules.filter(({ deleted }) => deleted).length,
  };
}

/**
 * The export of the stored version `n`, for reading back a write whose access was just
 * checked: it asks GitHub nothing, so a failing GitHub cannot hide a stored version.
 */
export async function storedMarkdown(
  { storage }: ProposalContext,
  id: string,
  n: number,
): Promise<string> {
  const project = await current(storage, id);
  return exportMarkdown(await readVersion(storage, project, n));
}
