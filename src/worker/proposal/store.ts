// The projects of one installation and their Proposals in its object's storage
// (Proposal R2.12, R14.5, R14.9). A version is a manifest of section hashes, and a
// section is stored by the hash of its content, so a write stores only the sections it
// changed and a read costs one version whatever the history holds (R2.15). Every
// change is made by one of the writers here under one lock and issued as one batch of
// writes without an `await` between them, so storage applies all of it or none.
import type { DurableObjectStorage } from "cloudflare:workers";
import { WorkerError } from "../http.ts";
import {
  impactKey,
  projectKey,
  projectPrefix,
  projectRepoKey,
  sectionKey,
  versionKey,
  versionPrefix,
  manifestKey,
} from "../keys.ts";
import {
  type Difference,
  limits,
  plainSection,
  type Proposal,
  type Section,
} from "./model.ts";
import type { Impact } from "./impact.ts";
import { readStaging, stagingDeletions } from "./staging.ts";

/** A repository by its GitHub id, which a rename keeps, and the name it had. */
export interface ProjectRepo {
  id: number;
  name: string;
}

export interface Project {
  id: string;
  name: string;
  repos: ProjectRepo[];
  /** The login that created it. */
  createdBy: string;
  at: number;
  /** The newest version; 0 before the first write. */
  latest: number;
}

export interface Editor {
  id: number;
  login: string;
}

export interface Version {
  n: number;
  by: Editor;
  at: number;
  added: string[];
  changed: string[];
  deleted: string[];
  /** Whether content without ids changed. */
  text: boolean;
  /**
   * Whether the version recorded an impact (the `pimp:` key) or needed none. A version
   * written before impacts existed has neither mark.
   */
  impact?: "recorded" | "not_needed";
}

const tails = new WeakMap<DurableObjectStorage, Promise<unknown>>();

/**
 * Runs `work` after every earlier change of this object ended, so that what it read
 * is still what is stored when it writes. `work` asks nothing of GitHub.
 */
export function locked<T>(
  storage: DurableObjectStorage,
  work: () => Promise<T>,
): Promise<T> {
  const run = (tails.get(storage) ?? Promise.resolve()).then(work);
  tails.set(storage, run.catch(() => {}));
  return run;
}

export const readProject = (storage: DurableObjectStorage, id: string) =>
  storage.get<Project>(projectKey(id));

export async function allProjects(storage: DurableObjectStorage): Promise<Project[]> {
  return [...(await storage.list<Project>({ prefix: projectPrefix })).values()];
}

/** The project the repository with this GitHub id belongs to. */
export const projectOfRepo = (storage: DurableObjectStorage, repo: number) =>
  storage.get<string>(projectRepoKey(repo));

/** Stores a project's record and the index of the repository it just gained. */
export async function writeProject(
  storage: DurableObjectStorage,
  project: Project,
  gained?: number,
): Promise<void> {
  await Promise.all([
    storage.put(projectKey(project.id), project),
    ...(gained === undefined
      ? []
      : [storage.put(projectRepoKey(gained), project.id)]),
  ]);
}

/** Stores the project without the repository `repo`, and drops that one's index. */
export async function writeDetached(
  storage: DurableObjectStorage,
  project: Project,
  repo: number,
): Promise<void> {
  const repos = project.repos.filter(({ id }) => id !== repo);
  await Promise.all([
    storage.put(projectKey(project.id), { ...project, repos }),
    storage.delete(projectRepoKey(repo)),
  ]);
}

/**
 * Reads which projects hold the repositories that left the installation, and returns
 * what takes them out, for the caller to issue with its own writes. A project that
 * loses its last repository is kept: nobody can read it any more, and it goes with
 * the installation. An import it holds in parts is deleted: nobody could finish it.
 */
export async function repoRemovals(
  storage: DurableObjectStorage,
  repos: readonly number[],
): Promise<() => Array<Promise<unknown>>> {
  const projects = new Map<string, Project>();
  const indexes: string[] = [];
  for (const repo of repos) {
    const id = await projectOfRepo(storage, repo);
    const project = id === undefined
      ? undefined
      : (projects.get(id) ?? await readProject(storage, id));
    if (project !== undefined) {
      const left = project.repos.filter((item) => item.id !== repo);
      projects.set(project.id, { ...project, repos: left });
      indexes.push(projectRepoKey(repo));
    }
  }
  const left = [...projects.values()]
    .filter(({ repos, latest }) => repos.length === 0 && latest === 0);
  const staged = await Promise.all(left.map(async ({ id }) =>
    ({ id, staging: await readStaging(storage, id) })));
  return () => [
    ...[...projects.values()].map((item) => storage.put(projectKey(item.id), item)),
    ...indexes.map((key) => storage.delete(key)),
    ...staged.flatMap(({ id, staging }) => stagingDeletions(storage, id, staging)),
  ];
}

/** The SHA-256 of the UTF-8 bytes of `text`, in lowercase hex. */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const sectionHash = (section: Section) => sha256Hex(JSON.stringify(section));

async function readManifest(
  storage: DurableObjectStorage,
  project: Project,
  n: number,
): Promise<string[]> {
  if (n === 0) {
    return [];
  }
  const manifest = Number.isInteger(n) && n > 0 && n <= project.latest
    ? await storage.get<string[]>(manifestKey(project.id, n))
    : undefined;
  if (manifest === undefined) {
    const message = `The project has no version ${n}`;
    throw new WorkerError(404, "VERSION_UNKNOWN", message);
  }
  return manifest;
}

/** The Proposal as of version `n`; version 0 is the empty one before any write. */
export async function readVersion(
  storage: DurableObjectStorage,
  project: Project,
  n: number,
): Promise<Proposal> {
  const sections: Section[] = [];
  for (const hash of await readManifest(storage, project, n)) {
    const section = await storage.get<Section>(sectionKey(project.id, hash));
    if (section === undefined) {
      // Only the removal of the installation deletes sections.
      const message = "The App has no such installation";
      throw new WorkerError(404, "INSTALLATION_UNKNOWN", message);
    }
    sections.push(section);
  }
  return { sections };
}

/**
 * Stores `next` as the version after the latest one. The first version also deletes an
 * import held in parts, which could no longer be written. The caller holds the lock.
 */
export async function writeVersion(
  storage: DurableObjectStorage,
  project: Project,
  next: Proposal,
  difference: Difference,
  by: Editor,
  now: number,
  impact?: Impact,
): Promise<Version> {
  const stored = new Set(await readManifest(storage, project, project.latest));
  const sections = next.sections.map(plainSection);
  const hashes = await Promise.all(sections.map(sectionHash));
  const n = project.latest + 1;
  const { added, changed, deleted } = difference;
  const text = difference.sections.length > 0;
  const version: Version = {
    n,
    by,
    at: now,
    added,
    changed,
    deleted,
    text,
    impact: impact === undefined ? "not_needed" : "recorded",
  };
  const staging = project.latest === 0
    ? await readStaging(storage, project.id)
    : undefined;
  await Promise.all([
    ...stagingDeletions(storage, project.id, staging),
    ...hashes.flatMap((hash, index) => stored.has(hash)
      ? []
      : [storage.put(sectionKey(project.id, hash), sections[index])]),
    storage.put(manifestKey(project.id, n), hashes),
    storage.put(versionKey(project.id, n), version),
    ...(impact === undefined ? [] : [storage.put(impactKey(project.id, n), impact)]),
    storage.put(projectKey(project.id), { ...project, latest: n }),
  ]);
  return version;
}

/** One page of versions from `from` on, and where the next page starts. */
export async function versionPage(
  storage: DurableObjectStorage,
  project: Project,
  from: number,
): Promise<{ versions: Version[]; next?: number }> {
  const first = Number.isInteger(from) && from > 0 ? from : 1;
  const found = await storage.list<Version>({
    prefix: versionPrefix(project.id),
    start: versionKey(project.id, first),
    limit: limits.versionsPerPage,
  });
  const versions = [...found.values()];
  const last = versions.at(-1)?.n ?? project.latest;
  return { versions, ...(last < project.latest ? { next: last + 1 } : {}) };
}

/**
 * What version `n` recorded of its impact: `recorded` with the impact, `not_needed`,
 * or `not_recorded` for a version written before impacts existed.
 */
export async function readImpact(
  storage: DurableObjectStorage,
  project: Project,
  n: number,
): Promise<{ impact: "recorded" | "not_needed" | "not_recorded"; stored?: Impact }> {
  const version = Number.isInteger(n) && n > 0 && n <= project.latest
    ? await storage.get<Version>(versionKey(project.id, n))
    : undefined;
  if (version === undefined) {
    const message = `The project has no version ${n}`;
    throw new WorkerError(404, "VERSION_UNKNOWN", message);
  }
  if (version.impact === undefined) {
    return { impact: "not_recorded" };
  }
  if (version.impact === "not_needed") {
    return { impact: "not_needed" };
  }
  const stored = await storage.get<Impact>(impactKey(project.id, n));
  if (stored === undefined) {
    // Only the removal of the installation deletes impacts.
    const message = "The App has no such installation";
    throw new WorkerError(404, "INSTALLATION_UNKNOWN", message);
  }
  return { impact: "recorded", stored };
}
