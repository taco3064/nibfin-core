// One installation's object and what GitHub says of its users' repositories, for the
// tests of projects and Proposals.
import {
  appConfig,
  fakeDeps,
  FakeState,
  installationId,
  type Reply,
} from "../fake-worker.test.ts";
import { installationState } from "../removal.ts";
import {
  applyEdits,
  createProject,
  type Edit,
  type ProposalContext,
  readProposal,
} from "./index.ts";

export type Access = "read" | "write" | "admin";

export interface Repo {
  id: number;
  name: string;
}

export const app: Repo = { id: 1, name: "acme/app" };
export const lib: Repo = { id: 2, name: "acme/lib" };
export const web: Repo = { id: 3, name: "acme/web" };

const listPath = `GET /user/installations/${installationId}/repositories`;

/** GitHub's list of the repositories the user was given access to. */
export function repoList(
  granted: ReadonlyArray<readonly [Repo, Access]>,
  total = granted.length,
): Reply {
  return {
    status: 200,
    body: {
      total_count: total,
      repositories: granted.map(([{ id, name }, access]) => ({
        id,
        full_name: name,
        permissions: {
          admin: access === "admin",
          push: access !== "read",
          pull: true,
        },
      })),
    },
  };
}

/** The token GitHub mints for an announcement, and what it lists for that token. */
export function announceRoutes(
  repos: readonly Repo[] = [app, lib, web],
): Record<string, Reply> {
  return {
    [`POST /app/installations/${installationId}/access_tokens`]: {
      status: 201,
      body: { token: "ghs_project", expires_at: "2026-01-01T00:00:00Z" },
    },
    "GET /installation/repositories": {
      status: 200,
      body: {
        total_count: repos.length,
        repositories: repos.map(({ id, name }) =>
          ({ id, name: name.split("/")[1], full_name: name })),
      },
    },
    ...Object.fromEntries(repos.map(({ name }) =>
      [`POST /repos/${name}/dispatches`, { status: 204 }])),
  };
}

export function fakeProjects() {
  const state = new FakeState();
  const installation = installationState(state);
  /** The work every call left to run after its answer. */
  const pending: Promise<unknown>[] = [];

  /** The calls of a user who was given `granted`. */
  const as = (
    login: string,
    granted: ReadonlyArray<readonly [Repo, Access]>,
    routes: Record<string, Reply> = {},
  ) => {
    const deps = fakeDeps({
      "GET /user": { status: 200, body: { id: login.length, login } },
      "GET /user/installations": {
        status: 200,
        body: { installations: [{ id: installationId }] },
      },
      [listPath]: repoList(granted),
      ...announceRoutes(),
      ...routes,
    });
    const context: ProposalContext = {
      storage: installation.storage,
      deps,
      installation: installationId,
      token: `ghu_${login}`,
      config: appConfig,
      later: (work) => pending.push(work),
      requests: { used: 0 },
    };
    return context;
  };

  const owner = as("ann", [[app, "admin"], [lib, "admin"], [web, "admin"]]);
  return { state, installation, as, owner, pending };
}

/** A project of `app` whose Proposal has one numbered section with two rules. */
export async function seeded() {
  const fake = fakeProjects();
  const { owner } = fake;
  const { id } = await createProject(owner, "Plan", app.name);
  await applyEdits(owner, id, 0, [
    { kind: "addSection", number: 1, title: "Goals" },
    { kind: "addRule", section: 0, text: "One." },
    { kind: "addRule", section: 0, text: "Two." },
  ]);
  const edit = async (...edits: Edit[]) =>
    applyEdits(owner, id, (await readProposal(owner, id)).version, edits);
  return { ...fake, id, edit };
}
