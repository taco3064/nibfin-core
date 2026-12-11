// What the Worker does with projects and their Proposals (Proposal R14.5–R14.9,
// R14.12). Each function checks the caller against GitHub first (`access.ts`) and then,
// for a change, reads the project again under the lock, so that the check holds for
// the repositories the project has when it is written. No route calls them yet; the
// MCP tools are what expose them.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { GitHubDeps } from "../github.ts";
import { WorkerError } from "../http.ts";
import { adminOf, caller, mayRead, mayWrite, type Reach } from "./access.ts";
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
} from "./model.ts";
import {
  allProjects,
  type Editor,
  locked,
  type Project,
  projectOfRepo,
  readProject,
  readVersion,
  type Version,
  versionPage,
  writeDetached,
  writeProject,
  writeVersion,
} from "./store.ts";

export { exportMarkdown };
export type { Difference, Edit, Project, Proposal, Version };

/** What every call needs: the installation's object and the caller's user token. */
export interface ProposalContext {
  storage: DurableObjectStorage;
  deps: GitHubDeps;
  installation: number;
  token: string | undefined;
}

function invalid(reasons: string[]): WorkerError {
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
async function current(storage: DurableObjectStorage, id: string): Promise<Project> {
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
async function against(context: ProposalContext, id: string, repo?: string) {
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
    await writeProject(storage, project, id);
    return project;
  });
}

export async function renameProject(
  context: ProposalContext,
  id: string,
  name: string,
): Promise<Project> {
  const { found } = await against(context, id);
  const title = projectName(name);
  return locked(context.storage, async () => {
    const project = await current(context.storage, id);
    mayWrite(found, project);
    const renamed = { ...project, name: title };
    await writeProject(context.storage, renamed);
    return renamed;
  });
}

/** Needs admin of `repo` and write on the project through a repository it has. */
export async function attachRepo(
  context: ProposalContext,
  id: string,
  repo: string,
): Promise<Project> {
  const { found } = await against(context, id, repo);
  const added = adminOf(found, repo);
  return locked(context.storage, async () => {
    const project = await current(context.storage, id);
    mayWrite(found, project);
    const holder = await projectOfRepo(context.storage, added.id);
    if (holder === id) {
      return project;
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
    await writeProject(context.storage, grown, added.id);
    return grown;
  });
}

export async function detachRepo(
  context: ProposalContext,
  id: string,
  repo: string,
): Promise<void> {
  const { found } = await against(context, id, repo);
  const gone = adminOf(found, repo);
  await locked(context.storage, async () => {
    const project = await current(context.storage, id);
    if (!project.repos.some((item) => item.id === gone.id)) {
      return;
    }
    if (project.repos.length === 1) {
      const message = "A project keeps at least one repository";
      throw new WorkerError(409, "PROJECT_LAST_REPO", message);
    }
    await writeDetached(context.storage, project, gone.id);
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

export async function diffVersions(
  context: ProposalContext,
  id: string,
  from: number,
  to: number,
): Promise<Difference> {
  const project = await readable(context, id);
  return diffProposals(
    await readVersion(context.storage, project, from),
    await readVersion(context.storage, project, to),
  );
}

/**
 * Writes what `change` makes of the latest version as one new version, if `base` is
 * still the latest one and the result passes every check; otherwise nothing.
 */
async function write(
  context: ProposalContext,
  id: string,
  base: number,
  change: (latest: Proposal) => { next: Proposal; reasons: string[]; lines?: Lines },
): Promise<Version> {
  const { storage, deps } = context;
  const { user, found } = await against(context, id);
  return locked(storage, async () => {
    const project = await current(storage, id);
    mayWrite(found, project);
    if (base !== project.latest) {
      const message = `The latest version is ${project.latest}, not ${base}`;
      throw new WorkerError(409, "PROPOSAL_VERSION_CONFLICT", message);
    }
    const latest = await readVersion(storage, project, project.latest);
    const { next, reasons, lines } = change(latest);
    const structure = checkStructure(next, lines);
    reasons.push(...structure);
    const previous = project.latest === 0 ? undefined : latest;
    reasons.push(...checkTransition(previous, next, lines));
    // Only a well-formed Proposal can be rendered and measured.
    if (structure.length === 0 &&
        byteLength(exportMarkdown(next)) > limits.exportBytes) {
      reasons.push(`the export is larger than the ${limits.exportBytes} byte limit`);
    }
    if (reasons.length > 0) {
      throw invalid(reasons);
    }
    const by: Editor = { id: user.id, login: user.login };
    const difference = diffProposals(latest, next);
    return writeVersion(storage, project, next, difference, by, deps.now());
  });
}

export async function applyEdits(
  context: ProposalContext,
  id: string,
  base: number,
  edits: readonly Edit[],
): Promise<Version> {
  if (edits.length === 0 || edits.length > limits.edits) {
    throw invalid([`a batch holds 1–${limits.edits} edits`]);
  }
  return write(context, id, base, (latest) => applyBatch(latest, edits));
}

/** Replaces the Proposal with what an export holds, as one version (R14.12). */
export async function importMarkdown(
  context: ProposalContext,
  id: string,
  base: number,
  text: string,
): Promise<Version> {
  if (byteLength(text) > limits.exportBytes) {
    throw invalid([`the file is larger than the ${limits.exportBytes} byte limit`]);
  }
  return write(context, id, base, () => {
    const { proposal, lines, errors } = parseMarkdown(text);
    return { next: proposal, reasons: errors, lines };
  });
}
