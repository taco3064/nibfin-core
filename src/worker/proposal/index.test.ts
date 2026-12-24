// Projects and Proposals in an installation's object: ids, versions, export and
// import, access, repositories and removal.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { webhook } from "../drive-worker.test.ts";
import { fakeWorker } from "../fake-worker.test.ts";
import { failure, WorkerError } from "../http.ts";
import {
  app,
  fakeProjects,
  lib,
  repoList,
  seeded,
  web,
} from "./fake-project.test.ts";
import {
  applyEdits,
  attachRepo,
  createProject,
  detachRepo,
  diffVersions,
  exportMarkdown,
  importMarkdown,
  listProjects,
  listVersions,
  previewEdits,
  type ProposalContext,
  readImpact,
  readProposal,
  renameProject,
  ruleStates,
} from "./index.ts";
import { limits } from "./model.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => {
  logMock.mock.restore();
});

const code = (wanted: string) => (error: WorkerError) => {
  assert.equal(error.code, wanted, error.message);
  return true;
};

const reasons = (pattern: RegExp) => (error: WorkerError) => {
  assert.equal(error.code, "PROPOSAL_INVALID", error.message);
  assert.match((error.details!.reasons as string[]).join("\n"), pattern);
  return true;
};

const exported = async (context: ProposalContext, id: string) =>
  exportMarkdown(await readProposal(context, id));

describe("ids and versions", () => {
  it("never reuses an id and records who changed which", async () => {
    const { owner, id, edit } = await seeded();
    await edit({ kind: "deleteRule", id: "R1.2" });
    const third = await edit(
      { kind: "addRule", section: 0, text: "Three." },
      { kind: "editRule", id: "R1.1", text: "First." },
    );
    assert.deepEqual(
      { ...third, at: 0 },
      {
        n: 3,
        by: { id: 3, login: "ann" },
        at: 0,
        added: ["R1.3"],
        changed: ["R1.1"],
        deleted: [],
        text: false,
        impact: "not_needed",
        recorded: null,
      },
    );
    assert.equal(await exported(owner, id),
      "## 1. Goals\n\n- R1.1 First.\n- R1.2 (deleted) Two.\n- R1.3 Three.\n");
    const { versions } = await listVersions(owner, id);
    assert.deepEqual(versions.map(({ added, deleted }) => [added, deleted]),
      [[["R1.1", "R1.2"], []], [[], ["R1.2"]], [["R1.3"], []]]);
    // An older version stays as it was read.
    const first = await readProposal(owner, id, 1);
    assert.match(exportMarkdown(first), /- R1\.2 Two\./);
    assert.deepEqual((await readProposal(owner, id, 0)).sections, []);
    assert.deepEqual((await diffVersions(owner, id, 1, 3)).deleted, ["R1.2"]);
    await assert.rejects(readProposal(owner, id, 4), code("VERSION_UNKNOWN"));
    await assert.rejects(readProposal(owner, id, -1), code("VERSION_UNKNOWN"));
  });

  it("refuses a rule in the records and a block of an unknown kind", async () => {
    const { owner, id, state } = await seeded();
    const before = new Map(state.storage.data);
    const set = (fields: object) =>
      applyEdits(owner, id, 1, [{ kind: "editSection", section: 0, ...fields }]);
    const stray = { kind: "rule", id: "R1.9", text: "x", deleted: false };
    await assert.rejects(set({ records: [stray] }), reasons(/not rule/));
    const unknown = { kind: "code", text: 1 };
    await assert.rejects(set({ records: [unknown] }), reasons(/must be a string/));
    await assert.rejects(set({ records: [{ kind: "x" }] }), reasons(/not x/));
    assert.deepEqual(state.storage.data, before);
  });

  it("writes nothing for a stale base or a refused batch", async () => {
    const { owner, id, state } = await seeded();
    const before = new Map(state.storage.data);
    const add = [{ kind: "addRule", section: 0, text: "x" }] as const;
    await assert.rejects(applyEdits(owner, id, 0, add),
      code("PROPOSAL_VERSION_CONFLICT"));
    await assert.rejects(applyEdits(owner, id, 1, [
      { kind: "editRule", id: "R1.9", text: "x" },
      { kind: "addSection", number: 1, title: "Again" },
    ]), (error: WorkerError) => {
      assert.equal((error.details!.reasons as string[]).length, 2);
      return true;
    });
    await assert.rejects(applyEdits(owner, id, 1, [
      { kind: "editSection", section: 0, number: 2 },
    ]), reasons(/cannot be removed or renumbered/));
    await assert.rejects(applyEdits(owner, id, 1, []), reasons(/1–100 edits/));
    await assert.rejects(applyEdits(owner, id, 1,
      Array.from({ length: 101 }, () => add[0])), reasons(/1–100 edits/));
    assert.deepEqual(state.storage.data, before);
  });

  it("writes only one of two edits of the same base", async () => {
    const { owner, id } = await seeded();
    const add = [{ kind: "addRule", section: 0, text: "x" }] as const;
    const both = await Promise.allSettled(
      [applyEdits(owner, id, 1, add), applyEdits(owner, id, 1, add)]);
    assert.deepEqual(both.map(({ status }) => status), ["fulfilled", "rejected"]);
  });

  it("stores only the sections a write changed", async () => {
    const { state, edit } = await seeded();
    const stored = () =>
      [...state.storage.data.keys()].filter((key) => key.startsWith("psec:")).length;
    await edit({ kind: "addSection", number: 2, title: "More" });
    assert.equal(stored(), 2);
  });

  it("answers versions a page at a time", async () => {
    const { owner, id, edit } = await seeded();
    for (let n = 2; n <= limits.versionsPerPage + 1; n += 1) {
      await edit({ kind: "editRule", id: "R1.1", text: `${n}` });
    }
    const first = await listVersions(owner, id);
    assert.equal(first.versions.length, 100);
    assert.equal(first.next, 101);
    const rest = await listVersions(owner, id, first.next);
    assert.deepEqual(rest.versions.map(({ n }) => n), [101]);
    assert.equal(rest.next, undefined);
    assert.deepEqual((await listVersions(owner, id, 500)).versions, []);
    assert.equal((await listVersions(owner, id, -3)).versions[0].n, 1);
  });
});

describe("import", () => {
  it("keeps ids and gaps, and exports the same bytes", async () => {
    const { owner } = fakeProjects();
    const { id } = await createProject(owner, "Plan", app.name);
    const text = "## 4. Old\n\n- R4.2 a\n- R4.7 (deleted) b\n\n<details>\n" +
      "<summary>Records</summary>\n\nwhy\n\n</details>\n";
    const version = await importMarkdown(owner, id, 0, text);
    assert.deepEqual(version.added, ["R4.2", "R4.7"]);
    assert.equal(await exported(owner, id), text);
    await importMarkdown(owner, id, 1, await exported(owner, id));
    assert.equal(await exported(owner, id), text);
    const next = await applyEdits(owner, id, 2,
      [{ kind: "addRule", section: 0, text: "c" }]);
    assert.deepEqual(next.added, ["R4.8"]);
    await assert.rejects(importMarkdown(owner, id, 2, text),
      code("PROPOSAL_VERSION_CONFLICT"));
  });

  it("may not fill a gap, drop an id or restore one", async () => {
    const { owner, id, edit } = await seeded();
    await edit({ kind: "deleteRule", id: "R1.2" });
    const text = "## 1. Goals\n\n- R1.2 Two.\n";
    await assert.rejects(importMarkdown(owner, id, 2, text),
      reasons(/R1\.1 may not be removed[\s\S]*line 3: rule R1\.2 is deleted/));
    const gap = "## 1. Goals\n\n- R1.1 One.\n- R1.5 five\n";
    const other = await createProject(owner, "Other", lib.name);
    await importMarkdown(owner, other.id, 0, gap);
    await assert.rejects(importMarkdown(owner, other.id, 1,
      "## 1. Goals\n\n- R1.1 One.\n- R1.3 fill\n- R1.5 five\n"),
    reasons(/line 4: rule R1\.3 is not above/));
  });

  it("lists every reason of a malformed file", async () => {
    const { owner, id } = await seeded();
    const text = "## 1. Goals\n- R2.1 a\n\n\n## 1. Again\n";
    await assert.rejects(importMarkdown(owner, id, 1, text), (error: WorkerError) => {
      const found = (error.details!.reasons as string[]).join("\n");
      assert.match(found, /line 2: 1 blank line/);
      assert.match(found, /line 5: 1 blank line/);
      assert.match(found, /line 2: rule R2\.1 is in section 1/);
      assert.match(found, /line 5: section 1 appears twice/);
      return true;
    });
  });

  it("refuses a file or an export over the limit", async () => {
    const { owner, id } = await seeded();
    const huge = "x".repeat(limits.exportBytes + 1);
    await assert.rejects(importMarkdown(owner, id, 1, huge), reasons(/byte limit/));
    const block = "y".repeat(limits.blockBytes);
    const blocks = Array.from({ length: 65 },
      () => ({ kind: "text", text: block }) as const);
    await assert.rejects(applyEdits(owner, id, 1, [{
      kind: "editSection",
      section: 0,
      blocks: [{ kind: "rule", id: "R1.1" }, { kind: "rule", id: "R1.2" }, ...blocks],
    }]), reasons(/the export is larger/));
  });

  it("answers the reasons in the body", async () => {
    const { owner, id } = await seeded();
    const error: unknown = await importMarkdown(owner, id, 1, "x\n")
      .catch((found: unknown) => found);
    const body = await failure(error).json() as { code: string; reasons: string[] };
    assert.equal(body.code, "PROPOSAL_INVALID");
    assert.ok(body.reasons.length > 0);
  });
});

describe("access", () => {
  it("lets explicit access to a project repository read, and nothing else", async () => {
    const { as, id } = await seeded();
    const reader = as("bob", [[app, "read"]]);
    await readProposal(reader, id);
    assert.equal((await listProjects(reader)).length, 1);
    await assert.rejects(applyEdits(reader, id, 1,
      [{ kind: "deleteRule", id: "R1.1" }]), code("PROJECT_WRITE_DENIED"));
    await assert.rejects(renameProject(reader, id, "x"), code("PROJECT_WRITE_DENIED"));
    // A public repository the user was not given access to is not listed by GitHub.
    const stranger = as("eve", [[web, "admin"]]);
    await assert.rejects(readProposal(stranger, id), code("PROJECT_READ_DENIED"));
    await assert.rejects(listVersions(stranger, id), code("PROJECT_READ_DENIED"));
    await assert.rejects(diffVersions(stranger, id, 0, 1), code("PROJECT_READ_DENIED"));
    assert.deepEqual(await listProjects(stranger), []);
  });

  it("refuses when GitHub's list cannot be read to its end", async () => {
    const { as, id } = await seeded();
    const listed = repoList([[web, "admin"]], 500);
    const context = as("bob", [], {
      "GET /user/installations/42/repositories": listed,
    });
    // One short page ends the reading with fewer repositories than the total.
    await assert.rejects(readProposal(context, id), code("PROJECT_ACCESS_UNREADABLE"));
    await assert.rejects(listProjects(context), code("PROJECT_ACCESS_UNREADABLE"));
  });

  it("refuses another kind of token and one outside the installation", async () => {
    const { owner, id } = await seeded();
    await assert.rejects(readProposal({ ...owner, token: "ghp_x" }, id),
      code("USER_TOKEN_REQUIRED"));
    await assert.rejects(readProposal({ ...owner, installation: 7 }, id),
      code("NOT_IN_INSTALLATION"));
    await assert.rejects(readProposal(owner, "none"), code("PROJECT_UNKNOWN"));
  });

  it("needs admin to create and detach, and write besides to attach", async () => {
    const { as, id } = await seeded();
    const writer = as("bob", [[app, "write"], [lib, "write"]]);
    await assert.rejects(createProject(writer, "x", lib.name),
      code("REPO_ADMIN_REQUIRED"));
    await assert.rejects(attachRepo(writer, id, lib.name),
      code("REPO_ADMIN_REQUIRED"));
    await assert.rejects(detachRepo(writer, id, app.name),
      code("REPO_ADMIN_REQUIRED"));
    const outsider = as("eve", [[lib, "admin"], [app, "read"]]);
    await assert.rejects(attachRepo(outsider, id, lib.name),
      code("PROJECT_WRITE_DENIED"));
  });
});

describe("repositories", () => {
  it("marks a repository that is not listed, and only that refusal", async () => {
    const { as, id } = await seeded();
    const context = as("bob", [[app, "write"]]);
    for (const refusal of [
      () => createProject(context, "x", lib.name),
      () => attachRepo(context, id, lib.name, true),
      () => detachRepo(context, id, lib.name),
    ]) {
      await assert.rejects(refusal(), (error: WorkerError) => {
        assert.equal(error.code, "REPO_ADMIN_REQUIRED");
        assert.deepEqual(error.details, { unlisted: lib.name });
        assert.doesNotMatch(error.message, /admin/);
        return true;
      });
    }
    await assert.rejects(detachRepo(context, id, app.name), (error: WorkerError) => {
      assert.equal(error.message, `You need admin access to ${app.name}`);
      assert.equal(error.details, undefined);
      return true;
    });
  });

  it("marks an attach or detach that changes nothing", async () => {
    const { owner, id } = await seeded();
    assert.equal((await attachRepo(owner, id, app.name, true)).unchanged, true);
    assert.equal((await detachRepo(owner, id, lib.name, true)).unchanged, true);
    for (const preview of [true, false]) {
      assert.equal("unchanged" in await attachRepo(owner, id, lib.name, preview),
        false);
    }
    for (const preview of [true, false]) {
      assert.equal("unchanged" in await detachRepo(owner, id, lib.name, preview),
        false);
    }
  });

  it("keeps each repository in one project", async () => {
    const { owner, id } = await seeded();
    await assert.rejects(createProject(owner, "x", app.name), code("REPO_IN_PROJECT"));
    const other = await createProject(owner, "Other", lib.name);
    await assert.rejects(attachRepo(owner, id, "Acme/Lib"), code("REPO_IN_PROJECT"));
    assert.equal((await attachRepo(owner, id, app.name)).repos.length, 1);
    assert.equal((await attachRepo(owner, id, web.name)).repos.length, 2);
    await detachRepo(owner, id, web.name);
    await detachRepo(owner, id, web.name);
    await assert.rejects(detachRepo(owner, id, app.name), code("PROJECT_LAST_REPO"));
    assert.equal((await attachRepo(owner, other.id, web.name)).repos.length, 2);
    assert.equal((await renameProject(owner, id, "Renamed")).name, "Renamed");
  });

  it("holds the limits of names, repositories and projects", async () => {
    const { owner, id, installation } = await seeded();
    for (const name of ["", "a\nb", "x".repeat(101)]) {
      await assert.rejects(renameProject(owner, id, name),
        code("PROJECT_NAME_INVALID"));
    }
    const { storage } = installation;
    const project = (await listProjects(owner))[0];
    const repos = Array.from({ length: limits.repos },
      (_, i) => ({ id: i === 0 ? app.id : 100 + i, name: `acme/${i}` }));
    await storage.put(`project:${id}`, { ...project, repos });
    await assert.rejects(attachRepo(owner, id, web.name), code("PROJECT_REPOS_LIMIT"));
    for (let i = 1; i < limits.projects; i += 1) {
      await storage.put(`project:${i}`, { ...project, id: `${i}`, repos: [] });
    }
    await assert.rejects(createProject(owner, "x", web.name), code("PROJECTS_LIMIT"));
  });

  it("lists no repository of an installation without projects", async () => {
    const { owner } = fakeProjects();
    assert.deepEqual(await listProjects(owner), []);
  });

  it("reads only the project records to list, and one project else", async () => {
    const { owner, id, state } = await seeded();
    const read: string[] = [];
    const real = state.storage.list.bind(state.storage);
    const get = state.storage.get.bind(state.storage);
    const fresh = fakeProjects();
    for (const [key, value] of state.storage.data) {
      fresh.state.storage.data.set(key, value);
    }
    fresh.state.storage.get = (key) => {
      read.push(key);
      return get(key);
    };
    fresh.state.storage.list = (options) => {
      read.push(options.prefix!);
      return real(options);
    };
    const context = { ...owner, storage: fresh.installation.storage };
    await listProjects(context);
    assert.deepEqual(read, ["project:"]);
    read.length = 0;
    await readProposal(context, id);
    await listVersions(context, id);
    assert.ok(read.every((key) => key.includes(id)), read.join(" "));
  });
});

describe("removal", () => {
  const removed = (repo: { id: number; name: string }) => ({
    action: "removed",
    repositories_removed: [{ id: repo.id, full_name: repo.name }],
  });

  /** A webhook worker over the storage that holds a project of `app` and `lib`. */
  async function installed() {
    const fake = await seeded();
    await attachRepo(fake.owner, fake.id, lib.name);
    const w = fakeWorker();
    for (const [key, value] of fake.state.storage.data) {
      w.state.storage.data.set(key, value);
    }
    const context = { ...fake.owner, storage: w.storage };
    return { ...fake, w, context };
  }

  it("takes a removed repository out of its project", async () => {
    const { w, context, id } = await installed();
    await webhook(w, "installation_repositories", removed(lib));
    await webhook(w, "installation_repositories", removed(lib));
    assert.deepEqual((await listProjects(context))[0].repos,
      [{ id: app.id, name: app.name }]);
    assert.ok(!w.state.storage.data.has(`projrepo:${lib.id}`));
    await webhook(w, "installation_repositories", removed(app));
    assert.deepEqual(await listProjects(context), []);
    await assert.rejects(readProposal(context, id), code("PROJECT_READ_DENIED"));
    assert.ok(w.state.storage.data.has(`project:${id}`));
  });

  it("takes two repositories of one project out at once", async () => {
    const { w, id } = await installed();
    await webhook(w, "installation_repositories", {
      action: "removed",
      repositories_removed: [{ id: app.id }, { id: lib.id }],
    });
    assert.deepEqual(
      (w.state.storage.data.get(`project:${id}`) as { repos: unknown[] }).repos, []);
  });

  it("deletes every project with the installation", async () => {
    const { w } = await installed();
    await webhook(w, "installation", { action: "deleted" });
    assert.deepEqual([...w.state.storage.data.keys()], []);
  });

  it("writes nothing back after the removal", async () => {
    const { owner, id, installation, state } = await seeded();
    const real = owner.deps.fetch;
    owner.deps.fetch = async (input, init) => {
      const answer = await real(input, init);
      if (new URL(input as string).pathname.endsWith("/repositories")) {
        await installation.remove();
      }
      return answer;
    };
    await assert.rejects(applyEdits(owner, id, 1,
      [{ kind: "deleteRule", id: "R1.1" }]), code("INSTALLATION_UNKNOWN"));
    await assert.rejects(createProject(owner, "x", web.name),
      code("INSTALLATION_UNKNOWN"));
    assert.deepEqual([...state.storage.data.keys()], []);
  });

  it("says so when the removal overtakes a read", async () => {
    const { owner, id, installation } = await seeded();
    const { storage } = installation;
    const key = [...(await storage.list({ prefix: "psec:" })).keys()][0];
    await storage.delete(key);
    await assert.rejects(readProposal(owner, id), code("INSTALLATION_UNKNOWN"));
  });
});

describe("the rules publishing asks about", () => {
  const asked = [{ repo: app.id, ids: ["R1.1", "R1.2", "R9.9"] }];

  it("are those the latest version holds, the deleted ones marked", async () => {
    const { owner, edit } = await seeded();
    await edit({ kind: "deleteRule", id: "R1.2" });
    const states = await ruleStates(owner, [...asked, { repo: web.id, ids: [] }]);
    assert.deepEqual(states, [
      {
        repo: app.id,
        version: 2,
        rules: [{ id: "R1.1", deleted: false }, { id: "R1.2", deleted: true }],
      },
      { repo: web.id, unchecked: "project" },
    ]);
  });

  it("are not checked without a version or without access", async () => {
    const { owner, as } = fakeProjects();
    await createProject(owner, "Plan", app.name);
    assert.deepEqual(await ruleStates(owner, asked),
      [{ repo: app.id, unchecked: "version" }]);
    assert.deepEqual(await ruleStates(as("eve", [[web, "admin"]]), asked),
      [{ repo: app.id, unchecked: "project" }]);
  });

  it("say why the Proposal could not be read", async () => {
    const { as, owner, installation } = await seeded();
    const short = as("bob", [], {
      "GET /user/installations/42/repositories": repoList([[web, "admin"]], 500),
    });
    assert.deepEqual(await ruleStates(short, asked),
      [{ repo: app.id, failed: "PROJECT_ACCESS_UNREADABLE" }]);
    const get = installation.storage.get.bind(installation.storage);
    for (const [thrown, failed] of [
      [new Error("lost"), "WORKER_FAILED"],
      [new WorkerError(500, "STORAGE_FAILED", "no"), "STORAGE_FAILED"],
    ] as const) {
      installation.storage.get = async (key: string) => {
        if (key.startsWith("psec:")) {
          throw thrown;
        }
        return get(key);
      };
      const [state] = await ruleStates(owner, asked);
      installation.storage.get = get;
      assert.deepEqual(state, { repo: app.id, failed });
    }
  });

  it("throw a refused token and a used up quota", async () => {
    const { owner } = await seeded();
    const quota = "Exceeded allowed rows read in Durable Objects free tier.";
    for (const thrown of [
      new WorkerError(401, "USER_TOKEN_INVALID", "no"),
      new Error(quota),
    ]) {
      const storage = {
        ...owner.storage,
        list: () => {
          throw thrown;
        },
      } as unknown as typeof owner.storage;
      await assert.rejects(ruleStates({ ...owner, storage }, asked),
        (error) => error === thrown);
    }
  });
});

describe("the impact of a change", () => {
  const answer = (rules: string[], names: string[], reason = "Follows the rule.") =>
    ({ rules, repos: names, change: true, reason });
  const add = [{ kind: "addRule" as const, section: 0, text: "Three." }];

  /** The seeded project with a second repository, whose version 1 needed no impact. */
  async function twoRepos() {
    const fake = await seeded();
    await attachRepo(fake.owner, fake.id, lib.name);
    return fake;
  }

  it("previews the ids, repositories and missing pairs; bad edits refuse", async () => {
    const { owner, id } = await twoRepos();
    const preview = await previewEdits(owner, id, 1, [
      ...add,
      { kind: "editRule", id: "R1.1", text: "First." },
    ], [answer(["R1.3", "R7.7"], [app.name, "x/y"], " ")]);
    assert.equal(preview.impact.needed, true);
    assert.deepEqual(preview.impact, {
      needed: true,
      rules: ["R1.3", "R1.1"],
      repos: [app.name, lib.name],
      given: [answer(["R1.3", "R7.7"], [app.name, "x/y"], " ")],
      missing: [
        { rules: ["R1.3"], repos: [lib.name] },
        { rules: ["R1.1"], repos: [app.name, lib.name] },
      ],
      problems: [
        "impact entry 1 names R7.7, which the batch does not add, change or delete",
        "impact entry 1 names x/y, not a repository of the project",
        "impact entry 1 has an empty reason",
      ],
      complete: false,
    });
    await assert.rejects(previewEdits(owner, id, 1,
      [{ kind: "editRule", id: "R1.9", text: "x" }]), reasons(/R1\.9/));
    const text = await previewEdits(owner, id, 1,
      [{ kind: "addRecord", section: 0, block: { kind: "text", text: "Why." } }]);
    assert.deepEqual(text.impact, { needed: false });
  });

  it("refuses a write with every reason and stores nothing", async () => {
    const { owner, id, state, pending } = await twoRepos();
    const before = new Map(state.storage.data);
    const announced = pending.length;
    await assert.rejects(applyEdits(owner, id, 1, add), reasons(/R1\.3 has no answer/));
    const bad = [answer(["R1.3"], [app.name]), answer(["R1.3"], [app.name, "x/y"], "")];
    await assert.rejects(applyEdits(owner, id, 1, add, bad), (error: WorkerError) => {
      assert.equal(error.code, "PROPOSAL_INVALID");
      assert.deepEqual(error.details!.reasons, [
        "impact entry 2 names x/y, not a repository of the project",
        "impact entry 2 has an empty reason",
        "R1.3 for acme/app is answered more than once",
        "R1.3 has no answer for acme/lib",
      ]);
      return true;
    });
    assert.deepEqual(state.storage.data, before);
    assert.equal(pending.length, announced);
  });

  it("stores a complete impact with the version and reads it back", async () => {
    const { owner, id, pending } = await twoRepos();
    const given = [answer(["R1.3"], [app.name], "Code."), answer(["R1.3"], ["ACME/LIB"])];
    const written = await applyEdits(owner, id, 1, add, given);
    assert.equal(written.impact, "recorded");
    assert.deepEqual(written.recorded, {
      repos: [{ id: app.id, name: app.name }, { id: lib.id, name: lib.name }],
      entries: [answer(["R1.3"], [app.name], "Code."), answer(["R1.3"], [lib.name])],
    });
    await Promise.all(pending);
    const read = await readImpact(owner, id, 2);
    assert.deepEqual(read, { version: 2, impact: "recorded", ...written.recorded });
    const listed = await listVersions(owner, id);
    assert.deepEqual(listed.versions.map((version) => version.impact),
      ["not_needed", "recorded"]);
    assert.equal("entries" in listed.versions[1], false);
  });

  it("needs none for the first version, one repository or no changed rule", async () => {
    const { owner, id } = await twoRepos();
    assert.deepEqual(await readImpact(owner, id, 1),
      { version: 1, impact: "not_needed" });
    const text = await applyEdits(owner, id, 1,
      [{ kind: "addRecord", section: 0, block: { kind: "text", text: "Why." } }],
      [answer(["R1.1"], [app.name])]);
    assert.deepEqual([text.impact, text.recorded], ["not_needed", null]);
    assert.deepEqual(await readImpact(owner, id, 2),
      { version: 2, impact: "not_needed" });
    await detachRepo(owner, id, lib.name);
    const one = await applyEdits(owner, id, 2, add);
    assert.deepEqual([one.impact, one.recorded], ["not_needed", null]);
  });

  it("checks the repositories the project has when it writes", async () => {
    const { owner, id } = await twoRepos();
    const given = [answer(["R1.3"], [app.name, lib.name])];
    const preview = await previewEdits(owner, id, 1, add, given);
    assert.deepEqual(preview.impact.needed && preview.impact.complete, true);
    await attachRepo(owner, id, web.name);
    await assert.rejects(applyEdits(owner, id, 1, add, given),
      reasons(/R1\.3 has no answer for acme\/web/));
  });

  it("reads a version written before impacts as not recorded", async () => {
    const { owner, id, state } = await twoRepos();
    const key = "pver:" + id + ":0000000001";
    const version = await owner.storage.get<object>(key);
    await owner.storage.put(key, { ...version, impact: undefined });
    assert.deepEqual(await readImpact(owner, id, 1),
      { version: 1, impact: "not_recorded" });
    assert.ok(state.storage.data.size > 0);
  });

  it("says so when the removal overtakes the read of a stored impact", async () => {
    const { owner, id } = await twoRepos();
    await applyEdits(owner, id, 1, add, [answer(["R1.3"], [app.name, lib.name])]);
    await owner.storage.delete(`pimp:${id}:2`);
    await assert.rejects(readImpact(owner, id, 2), code("INSTALLATION_UNKNOWN"));
  });

  it("refuses the impact of a version that does not exist", async () => {
    const { owner, id } = await twoRepos();
    for (const n of [0, 2, 1.5]) {
      await assert.rejects(readImpact(owner, id, n), code("VERSION_UNKNOWN"));
    }
  });

  it("answers the entries of a large impact in pages of one version", async () => {
    const { owner, id } = await twoRepos();
    const text = "z".repeat(15_000);
    const many = Array.from({ length: 4 },
      () => ({ kind: "addRule" as const, section: 0, text }));
    const rules = ["R1.3", "R1.4", "R1.5", "R1.6"];
    const given = rules.map((rule) =>
      answer([rule], [app.name, lib.name], "r".repeat(20_000)));
    await applyEdits(owner, id, 1, many, given);
    const first = await readImpact(owner, id, 2);
    assert.ok(first.next !== undefined && first.entries!.length < 4);
    const second = await readImpact(owner, id, 2, first.next);
    assert.equal(first.entries!.length + second.entries!.length, 4);
    await assert.rejects(readImpact(owner, id, 1, first.next), code("CURSOR_INVALID"));
  });

  it("is read only by who may read the Proposal", async () => {
    const { as, id } = await twoRepos();
    const stranger = as("eve", []);
    await assert.rejects(readImpact(stranger, id, 1));
  });
});
