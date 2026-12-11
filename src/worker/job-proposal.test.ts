// `GET /jobs/{id}/proposal`: the project Proposal a host reads for a job it runs.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  knownLimit,
  registerRepo,
  settingRoutes,
  userToken,
  type Worker,
} from "./drive-worker.test.ts";
import { fakeWorker, ownerId, type Reply } from "./fake-worker.test.ts";
import type { Job } from "./queue.ts";
import { jobKey, projectKey, projectRepoKey } from "./keys.ts";
import { applyEdits, createProject, type ProposalContext } from "./proposal/index.ts";
import { fakeProjects } from "./proposal/fake-project.test.ts";

let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logMock = mock.method(console, "log", () => undefined);
});

afterEach(() => {
  logMock.mock.restore();
});

const repoRead = "GET /repos/acme/app";
const projectId = "11111111-2222-4333-8444-555555555555";
const markdown = "## 1. Goals\n\n- R1.1 One.\n";

/** The repository as GitHub answers both the registration check and the id read. */
const repository: Reply = {
  status: 200,
  body: { id: 1, full_name: "acme/app", permissions: { push: true } },
};

async function setup(read?: Reply) {
  const w = fakeWorker({
    routes: {
      ...settingRoutes(),
      "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      [repoRead]: read === undefined ? repository : [repository, read],
    },
  });
  await registerRepo(w);
  await knownLimit(w);
  const key = await checkIn(w);
  await connect(w, key, { claude: 4 });
  return { w, key };
}

/** A project of `acme/app` with one version, written as the MCP tools would. */
async function seed(w: Worker) {
  const owner = fakeProjects().as("ann", [[{ id: 1, name: "acme/app" }, "admin"]]);
  const context: ProposalContext = { ...owner, storage: w.storage };
  const { id } = await createProject(context, "Plan", "acme/app");
  await applyEdits(context, id, 0, [
    { kind: "addSection", number: 1, title: "Goals" },
    { kind: "addRule", section: 0, text: "One." },
  ]);
  return id;
}

/** A job running on the host `laptop`. */
async function started(w: Worker, key: string, stage = "scope") {
  const body = stage === "verify" ? { stage } : { stage, issue: 1, assignee: ownerId };
  const added = await addJob(w, key, { repo: "acme/app", ...body });
  return added.body.id as string;
}

const read = (w: Worker, key: string, id: string) =>
  call(w, `/jobs/${id}/proposal`, { token: key });

/** The reads of the repository other than the one a registration checks a user by. */
const repoReads = (w: Worker) => w.deps.calls.filter(
  (c) => `${c.method} ${c.url}` === repoRead && c.auth !== `Bearer ${userToken}`);

describe("a job's Proposal", () => {
  it("is the latest version, read with a metadata-only token", async () => {
    const { w, key } = await setup();
    const project = await seed(w);
    const id = await started(w, key);
    const before = w.deps.calls.length;
    const answer = await read(w, key, id);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.proposal, {
      project: { id: project, name: "Plan" },
      version: 1,
      markdown,
    });
    const mint = w.deps.calls.slice(before)
      .find((c) => c.url === "/app/installations/42/access_tokens");
    assert.deepEqual(mint?.body,
      { repositories: ["app"], permissions: { metadata: "read" } });
    assert.equal(repoReads(w)[0].auth, "Bearer ghs_x");
    assert.doesNotMatch(JSON.stringify(logMock.mock.calls), /ghs_x|Goals/);
  });

  it("goes to a collaborator's host that runs the job, and to no other", async () => {
    const { w, key } = await setup();
    await seed(w);
    const id = await started(w, key);
    const other = await checkIn(w, "desktop");
    const refused = await read(w, other, id);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "JOB_NOT_YOURS");
    assert.equal(refused.body.proposal, undefined);
    assert.deepEqual(repoReads(w), []);
    // The same job on another user's host.
    const real = w.deps.fetch;
    w.deps.fetch = (input, init) => (input as string).endsWith("/user")
      ? Promise.resolve(Response.json({ id: 200, login: "bea" }))
      : real(input, init);
    const theirs = await checkIn(w, "desktop", "ghu_COLLABORATOR");
    w.deps.fetch = real;
    const job = await w.storage.get<Job>(jobKey(id));
    await w.storage.put(jobKey(id), { ...job!, host: "200:desktop" });
    const answer = await read(w, theirs, id);
    assert.equal((answer.body.proposal as { version: number }).version, 1,
      JSON.stringify(answer.body));
  });

  it("is none for a host registered with a code on its stage", async () => {
    const { w, key } = await setup();
    await seed(w);
    const code = (await call(w, "/hosts/codes", { method: "POST", token: userToken }))
      .body.code as string;
    const hosted = (await call(w, "/hosts", {
      method: "POST",
      json: { name: "hosted", code },
    })).body.key as string;
    const id = await started(w, key, "verify");
    assert.equal((await read(w, hosted, id)).body.code, "JOB_NOT_YOURS");
    const job = await w.storage.get<Job>(jobKey(id));
    await w.storage.put(jobKey(id), { ...job!, host: `${ownerId}:hosted` });
    assert.deepEqual((await read(w, hosted, id)).body, { proposal: null });
    assert.deepEqual(repoReads(w), []);
  });

  it("asks GitHub nothing without any project", async () => {
    const { w, key } = await setup();
    const id = await started(w, key);
    assert.deepEqual((await read(w, key, id)).body, { proposal: null });
    assert.deepEqual(repoReads(w), []);
  });

  it("is none outside a project and before a project's first version", async () => {
    const { w, key } = await setup();
    const project = { id: projectId, name: "Plan", repos: [], latest: 0 };
    await w.storage.put(projectKey(projectId), project);
    const id = await started(w, key);
    assert.deepEqual((await read(w, key, id)).body, { proposal: null });
    await w.storage.put(projectRepoKey(1), projectId);
    assert.deepEqual((await read(w, key, id)).body, { proposal: null });
    assert.equal(repoReads(w).length, 2);
  });

  for (const [name, reply] of [
    ["fails", { status: 500 }],
    ["names no id", { status: 200, body: {} }],
  ] as const) {
    it(`is an error when reading the repository ${name}`, async () => {
      const { w, key } = await setup(reply);
      await seed(w);
      const answer = await read(w, key, await started(w, key));
      assert.equal(answer.status, 502);
      assert.equal(answer.body.code, "GITHUB_UNAVAILABLE");
    });
  }
});
