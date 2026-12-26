import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { plainRunner } from "../agent/commands.ts";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { AgentError } from "../agent/index.ts";
import { rejection } from "../github/fake-github.test.ts";
import { readIssueRecord } from "../github/index.ts";
import {
  defaultStageDeps,
  prepareStageJob,
  retryPrompt,
  runStageAgent,
  type StageJob,
} from "./agent.ts";
import { acceptorRole, writerRole } from "./deliver-roles.ts";
import { StageError } from "./errors.ts";
import {
  agentResult,
  fakeDeps,
  fakeIssue,
  fakeIssues,
  fakeSession,
  fakeUsage,
  jobContext,
  makeCommittedWorkspace,
  seedComment,
} from "./fake-job.test.ts";
import type { StageRole } from "./prompt.ts";
import { repairRole } from "./repair-roles.ts";
import { checkResult, type ResultDefinition, resultSchema, text } from "./result.ts";
import { reviewerRole } from "./review-roles.ts";
import { investigationRole, planRole } from "./scope-roles.ts";
import { scriptedRoles } from "./scripted.ts";
import { shapeAuthorRole, shapeChoiceRole, shapeValidatorRole } from "./shape-roles.ts";
import { readWorkspaceState } from "./workspace.ts";

const result: ResultDefinition<"done"> = {
  outcomes: { done: { required: ["summary"] } },
  fields: { summary: text("What was done.") },
  note: "Say done.",
};
const reader: StageRole = {
  name: "reader",
  title: "Reader",
  skill: "accept",
  work: "accept",
  readOnly: true,
  result,
};
const writer: StageRole = { ...reader, name: "writer", title: "Writer", readOnly: false };
const sections = [{ title: "Task", body: "Read." }];
const defaults = { outcome: "done", summary: "Default." };
const check = (value: unknown) => checkResult(result, value);
const finished = { outcome: "done", summary: "Finished." };
const done = agentResult(finished);

function runReader(stageJob: StageJob) {
  return runStageAgent(stageJob, reader, sections, defaults, check);
}

function runWriter(stageJob: StageJob) {
  return runStageAgent(stageJob, writer, sections, defaults, check);
}

let workspace: string;
before(async () => {
  workspace = await makeCommittedWorkspace("stage-agent-");
});

/** A workspace that ignores `cache/` (committed) and `/AGENTS.md` (`info/exclude`). */
async function ignoringWorkspace(prefix: string): Promise<string> {
  const dir = await makeCommittedWorkspace(prefix);
  await writeFile(join(dir, ".gitignore"), "cache/\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("add", ".gitignore");
  git(
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "ignore",
  );
  await mkdir(join(dir, ".git", "info"), { recursive: true });
  await writeFile(join(dir, ".git", "info", "exclude"), "/AGENTS.md\n");
  return dir;
}

async function job(steps: Parameters<typeof fakeDeps>[0], dir = workspace) {
  const issues = fakeIssues(fakeIssue());
  const fake = fakeDeps(steps, { tools: {}, skills: {}, models: {} });
  const prepared = await prepareStageJob(
    jobContext(dir),
    issues.github.client,
    fake.deps,
    [reader.skill],
  );
  return { issues, fake, job: prepared };
}

function resultInvalid(error: unknown): StageError {
  assert.ok(error instanceof StageError);
  assert.equal(error.code, "STAGE_RESULT_INVALID");
  return error;
}

describe("runStageAgent with a Proposal", () => {
  const authority = { title: "Product authority", body: "git show the base." };
  const proposal = { file: "/nibfin/proposal/proposal.md", version: 7 };

  async function promptFor(
    given: typeof proposal | undefined,
    role: StageRole = reader,
  ) {
    const issues = fakeIssues(fakeIssue());
    const fake = fakeDeps([done], { tools: {}, skills: {}, models: {} });
    const context = { ...jobContext(workspace), proposal: given };
    const prepared = await prepareStageJob(
      context, issues.github.client, fake.deps, [role.skill]);
    await runStageAgent(prepared, role, [...sections, authority], defaults, check);
    return { prompt: fake.runs[0].prompt, logs: fake.logs };
  }

  it("names the file and version as the one product authority of any role", async () => {
    for (const role of [reader, writer]) {
      const { prompt, logs } = await promptFor(proposal, role);
      assert.ok(logs.includes("Product authority: Proposal version 7"));
      assert.equal(prompt.split("## Product authority\n").length, 2);
      assert.match(prompt, /version 7 of its project's Proposal/);
      assert.ok(prompt.includes("`/nibfin/proposal/proposal.md`"));
      assert.match(prompt, /It overrides any product authority/);
      assert.doesNotMatch(prompt, /git show the base/);
      assert.match(prompt, /## Task\n\nRead\./);
    }
  });

  it("keeps the stage's own sections without one", async () => {
    const { prompt } = await promptFor(undefined);
    assert.match(prompt, /## Product authority\n\ngit show the base\./);
    assert.doesNotMatch(prompt, /Proposal/);
  });
});

describe("runStageAgent", () => {
  it("runs the role with its skill text and schema and returns its result", async () => {
    const t = await job([done]);
    assert.deepEqual(await runReader(t.job), finished);
    const [run] = t.fake.runs;
    assert.equal(run?.provider, "claude");
    assert.equal("model" in run, false);
    assert.equal("resume" in run, false);
    assert.deepEqual(run.schema, resultSchema(result));
    assert.match(run.prompt, /^SKILL TEXT OF accept\n\n---\n\nYour role is Reader\./);
    assert.match(run.prompt, /## Result format\n\nReturn your result through the/);
    assert.deepEqual(t.fake.skillReads, ["accept"]);
    assert.deepEqual(t.fake.toolPreparations, [{ tools: {}, cacheDir: "/cache" }]);
  });

  it("asks the same session once for a valid result", async () => {
    const t = await job([agentResult({ outcome: "done", note: "x" }), done]);
    assert.deepEqual(await runReader(t.job), finished);
    const [, retry] = t.fake.runs;
    assert.equal(retry.resume, fakeSession);
    assert.deepEqual(retry.schema, resultSchema(result));
    assert.equal(retry.prompt, retryPrompt(reader, 'unknown field "note"'));
    assert.match(retry.prompt, /^Your result for the role Reader is invalid: unknown/);
    assert.match(retry.prompt, /Do no other work and change no files\.$/);
    assert.equal("beforeStart" in retry, false);
    assert.deepEqual(t.fake.logs, [
      'Reader: The agent result is invalid: unknown field "note".',
      "Reader: asking the same session once for a valid result",
    ]);
  });

  it("treats a missing structured result as invalid", async () => {
    const t = await job(["Done, in prose.", done]);
    assert.deepEqual(await runReader(t.job), finished);
    assert.equal(
      t.fake.runs[1]?.prompt,
      retryPrompt(reader, "the CLI returned no structured result"),
    );
  });

  it("stops with both reasons and the last final message", async () => {
    const second = agentResult({ outcome: "other" });
    const t = await job(["Prose only.", second]);
    const error = resultInvalid(
      await rejection(runReader(t.job)),
    );
    assert.equal(
      error.message,
      [
        "The agent result is invalid: the CLI returned no structured result.",
        "Asked once in the same session for a valid result, it is still invalid: " +
          'outcome must be one of "done".',
        "Final message:",
        second,
        "Structured result:",
        second,
      ].join("\n"),
    );
    assert.equal(t.fake.runs.length, 2);
  });

  it("leaves out the structured result when the last run returned none", async () => {
    const t = await job([agentResult({ outcome: "done" }), "Still prose."]);
    const error = resultInvalid(
      await rejection(runReader(t.job)),
    );
    assert.equal(
      error.message,
      [
        'The agent result is invalid: summary is required for outcome "done".',
        "Asked once in the same session for a valid result, it is still invalid: " +
          "the CLI returned no structured result.",
        "Final message:",
        "Still prose.",
      ].join("\n"),
    );
  });

  it("cannot retry without a session id", async () => {
    const t = await job([]);
    t.fake.deps.runAgent = async (options) => {
      await options.beforeStart?.();
      t.fake.runs.push(options);
      const output = { finalMessage: "x", structured: undefined, session: undefined };
      return { exitCode: 0, ...output, usage: fakeUsage };
    };
    const error = resultInvalid(
      await rejection(runReader(t.job)),
    );
    assert.equal(
      error.message,
      [
        "The agent result is invalid: the CLI returned no structured result.",
        "The CLI reported no session id, so Core could not ask the same session for a " +
          "valid result.",
        "Final message:",
        "x",
      ].join("\n"),
    );
    assert.equal(t.fake.runs.length, 1);
  });

  it("runs beforeRetry only before a retry, and stops when it throws", async () => {
    const calls: string[] = [];
    const ok = await job([done]);
    const beforeRetry = () => {
      calls.push("beforeRetry");
      return Promise.resolve();
    };
    await runStageAgent(ok.job, reader, sections, defaults, check, { beforeRetry });
    assert.deepEqual(calls, []);
    const retried = await job(["Prose.", done]);
    await runStageAgent(retried.job, reader, sections, defaults, check, { beforeRetry });
    assert.deepEqual(calls, ["beforeRetry"]);
    const halted = new Error("halted");
    const t = await job(["Prose.", done]);
    const run = runStageAgent(t.job, reader, sections, defaults, check, {
      beforeRetry: () => Promise.reject(halted),
    });
    assert.equal(await rejection(run), halted);
    assert.equal(t.fake.runs.length, 1);
  });

  it("rethrows an error of the check that is not a result check", async () => {
    const t = await job([done]);
    const broken = new Error("broken check");
    const run = runStageAgent(t.job, reader, sections, defaults, () => {
      throw broken;
    });
    assert.equal(await rejection(run), broken);
  });

  it("lets a writing role change the workspace", async () => {
    const dir = await makeCommittedWorkspace("stage-writer-");
    const t = await job(
      [
        async () => {
          await writeFile(join(dir, "change.txt"), "x");
          return done;
        },
      ],
      dir,
    );
    assert.deepEqual(await runWriter(t.job), finished);
  });

  it("refuses a read-only role in a workspace with changes", async () => {
    const dir = await makeCommittedWorkspace("stage-dirty-");
    await writeFile(join(dir, "left.txt"), "x");
    const t = await job(["unused"], dir);
    const error = await rejection(runReader(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_WORKSPACE_MODIFIED");
    assert.equal(error.message, "The workspace has changes before Reader:\n?? left.txt");
    assert.deepEqual(t.fake.runs, []);
  });

  it("records the workspace after generated agent config", async () => {
    const dir = await ignoringWorkspace("stage-generated-");
    const t = await job([], dir);
    t.fake.deps.runAgent = async (options) => {
      // Like rulesync: generated files are written and excluded before the hook.
      await writeFile(join(dir, "AGENTS.md"), "rules");
      await options.beforeStart?.();
      const output = { finalMessage: done, structured: finished, session: "s" };
      return { exitCode: 0, ...output, usage: fakeUsage };
    };
    assert.deepEqual(await runReader(t.job), finished);
  });

  const ignoredFiles = [
    "AGENTS.md",
    "cache/deep/notes.md",
    "cache/kept.md",
    "cache/nested/.git/HEAD",
  ];
  /** Each ignored file present, with its content (`HEAD` by presence only). */
  const readIgnored = (dir: string) =>
    ignoredFiles
      .filter((file) => existsSync(join(dir, file)))
      .map((file) =>
        file.endsWith("HEAD") ? file : `${file}=${readFileSync(join(dir, file), "utf8")}`,
      );
  const effects: [string, (dir: string) => Promise<unknown>, string[]][] = [
    [
      "adds ignored files",
      async (dir) => {
        await mkdir(join(dir, "cache", "deep"));
        await writeFile(join(dir, "cache", "deep", "notes.md"), "new");
        await writeFile(join(dir, "AGENTS.md"), "new");
      },
      ["AGENTS.md=new", "cache/deep/notes.md=new", "cache/kept.md=old"],
    ],
    ["removes an ignored file", (dir) => rm(join(dir, "cache", "kept.md")), []],
    [
      "rewrites an ignored file",
      (dir) => writeFile(join(dir, "cache", "kept.md"), "new"),
      ["cache/kept.md=new"],
    ],
    [
      "adds an ignored nested repository",
      (dir) => {
        execFileSync("git", ["init", "--quiet", join(dir, "cache", "nested")]);
        return Promise.resolve();
      },
      ["cache/kept.md=old", "cache/nested/.git/HEAD"],
    ],
  ];
  for (const [does, effect, left] of effects) {
    for (const turn of ["first", "resumed"]) {
      it(`passes when the ${turn} run of a read-only role ${does}`, async () => {
        const dir = await ignoringWorkspace("stage-ignored-");
        await mkdir(join(dir, "cache"));
        await writeFile(join(dir, "cache", "kept.md"), "old");
        const acting = () => effect(dir).then(() => done);
        const steps = turn === "first" ? [acting] : ["Prose.", acting];
        const runs = steps.length;
        const t = await job(steps, dir);
        assert.deepEqual(await runReader(t.job), finished);
        assert.equal(t.fake.runs.length, runs);
        assert.deepEqual(readIgnored(dir), left);
        // The two lines of a retry; nothing is logged about ignored files.
        assert.equal(t.fake.logs.length, turn === "first" ? 0 : 2);
      });
    }
  }

  it("lists no ignored entry when a read-only role also left a file", async () => {
    const dir = await ignoringWorkspace("stage-mixed-");
    const t = await job(
      [
        async () => {
          await writeFile(join(dir, "AGENTS.md"), "x");
          await writeFile(join(dir, "left.txt"), "x");
          return done;
        },
      ],
      dir,
    );
    const error = await rejection(runReader(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.message, "Reader changed the workspace:\n+ ?? left.txt");
  });

  it("detects a tracked file a read-only role changed or removed", async () => {
    for (const [act, entry] of [
      [(file: string) => writeFile(file, "changed\n"), " M .gitignore"],
      [(file: string) => rm(file), " D .gitignore"],
    ] as const) {
      const dir = await ignoringWorkspace("stage-tracked-");
      const acting = () => act(join(dir, ".gitignore")).then(() => done);
      const t = await job([acting], dir);
      const error = await rejection(runReader(t.job));
      assert.ok(error instanceof StageError);
      assert.equal(error.code, "STAGE_WORKSPACE_MODIFIED");
      assert.equal(error.message, `Reader changed the workspace:\n+ ${entry}`);
    }
  });

  it("shows both paths of a file a read-only role renamed", async () => {
    const dir = await makeCommittedWorkspace("stage-rename-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    await writeFile(join(dir, "old.txt"), "content\n");
    git("add", "old.txt");
    git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "a");
    const t = await job(
      [
        () => {
          git("mv", "old.txt", "new.txt");
          return done;
        },
      ],
      dir,
    );
    const error = await rejection(runReader(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.message, "Reader changed the workspace:\n+ R  new.txt <- old.txt");
  });

  it("checks the workspace before the result, so no retry follows a change", async () => {
    const dir = await makeCommittedWorkspace("stage-changed-invalid-");
    const t = await job(
      [
        async () => {
          await writeFile(join(dir, "left.txt"), "x");
          return "Prose.";
        },
        done,
      ],
      dir,
    );
    const error = await rejection(runReader(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_WORKSPACE_MODIFIED");
    assert.equal(t.fake.runs.length, 1);
  });

  it("compares the workspace again after the resumed run", async () => {
    const dir = await makeCommittedWorkspace("stage-changed-retry-");
    const t = await job(
      [
        "Prose.",
        async () => {
          await writeFile(join(dir, "left.txt"), "x");
          return done;
        },
      ],
      dir,
    );
    const error = await rejection(runReader(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_WORKSPACE_MODIFIED");
    assert.equal(error.message, "Reader changed the workspace:\n+ ?? left.txt");
    assert.equal(t.fake.runs.length, 2);
  });

  it("fails closed when the workspace was not recorded", async () => {
    const t = await job([]);
    const output = { finalMessage: done, structured: finished, session: "s" };
    t.fake.deps.runAgent = () =>
      Promise.resolve({ exitCode: 0, ...output, usage: fakeUsage });
    const error = await rejection(runReader(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_WORKSPACE_MODIFIED");
    assert.equal(error.message, "The workspace was not recorded before Reader started");
  });

  it("does not record the workspace for a writing role", async () => {
    const t = await job([done]);
    await runWriter(t.job);
    assert.equal("beforeStart" in t.fake.runs[0], false);
  });

  it("refuses a read-only role that moved HEAD", async () => {
    const dir = await makeCommittedWorkspace("stage-head-");
    const t = await job(
      [
        () => {
          execFileSync(
            "git",
            ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit"].concat([
              "--quiet",
              "--allow-empty",
              "-m",
              "sneaky",
            ]),
            { cwd: dir },
          );
          return done;
        },
      ],
      dir,
    );
    const error = await rejection(runReader(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_WORKSPACE_MODIFIED");
    assert.match(error.message, /^Reader moved HEAD from [0-9a-f]+ to [0-9a-f]+$/);
  });

  it("rethrows other agent failures without a login comment", async () => {
    const failure = new AgentError("AGENT_RUN_FAILED", "boom", { exitCode: 2 });
    const t = await job([failure]);
    const run = runReader(t.job);
    assert.equal(await rejection(run), failure);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  it("reads GitHub fresh before and after the agent runs", async () => {
    const t = await job([
      () => {
        // The agent's time passes; GitHub changes meanwhile.
        t.issues.main.labels.push("pause");
        return done;
      },
      new AgentError("AGENT_RUN_FAILED", "boom", { exitCode: 2 }),
    ]);
    const { client } = t.issues.github;
    const labels = async () =>
      (await readIssueRecord(client, { owner: "acme", repo: "app", number: 1 })).labels;
    assert.deepEqual(await labels(), ["scope"]);
    t.issues.main.labels.push("shaped");
    await runReader(t.job);
    assert.deepEqual(await labels(), ["scope", "shaped", "pause"]);
    t.issues.main.labels.splice(0);
    await rejection(runReader(t.job));
    assert.deepEqual(await labels(), []);
  });

  it("settles the login comment once per Job", async () => {
    const t = await job([done, done]);
    seedComment(t.issues, t.issues.main, "<!-- nibfin:agent-login -->\nLogin expired.");
    await runReader(t.job);
    const [login] = t.issues.marked("agent-login");
    const expired = "<!-- nibfin:agent-login -->\nExpired again.";
    login.body = expired;
    await runReader(t.job);
    assert.equal(login.body, expired);
    assert.equal(t.issues.github.writes().length, 1);
  });
});

describe("readWorkspaceState", () => {
  it("rejects a directory that is not a Git checkout", async () => {
    const dir = await mkdtemp(join(await makeTempDir("not-git-"), "dir-"));
    await writeFile(join(dir, ".git"), "gitdir: missing-git-dir\n");
    const error = await rejection(readWorkspaceState(dir, plainRunner));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_INPUT_INVALID");
    assert.match(error.message, /^NIBFIN_WORKSPACE is not a usable Git checkout: /);
  });
});

describe("prepareStageJob", () => {
  it("checks the host memory before reading the configuration", async () => {
    const issues = fakeIssues(fakeIssue());
    const fake = fakeDeps([]);
    const context = { ...jobContext(workspace), memoryRequired: 64 * 1024 ** 3 };
    const error = await rejection(
      prepareStageJob(context, issues.github.client, fake.deps, []),
    );
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_HOST_MEMORY_LOW");
    assert.deepEqual(fake.configReads, []);
    const enough = { ...context, memoryRequired: 1024 ** 3 };
    await prepareStageJob(enough, issues.github.client, fake.deps, []);
    assert.deepEqual(fake.configReads, [workspace]);
  });

  it("resolves each named skill once, before any run", async () => {
    const issues = fakeIssues(fakeIssue());
    const fake = fakeDeps([done]);
    const context = jobContext(workspace);
    const skills = ["shape", "accept", "shape"] as const;
    const prepared = await prepareStageJob(
      context,
      issues.github.client,
      fake.deps,
      skills,
    );
    assert.deepEqual(fake.skillReads, ["shape", "accept"]);
    const value = await runStageAgent(prepared, reader, sections, defaults, check);
    assert.deepEqual(value, finished);
    assert.deepEqual(fake.skillReads, ["shape", "accept"]);
  });

  it("keeps the base checkout's extension after the workspace changes", async () => {
    const dir = await makeCommittedWorkspace("stage-skill-base-");
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs", "accept.md"), "BASE EXTENSION");
    const issues = fakeIssues(fakeIssue());
    const fake = fakeDeps([done]);
    fake.deps.resolveRoleSkill = defaultStageDeps.resolveRoleSkill;
    fake.deps.readNibfinConfig = () =>
      Promise.resolve({
        tools: {},
        skills: { accept: { mode: "extend", path: "docs/accept.md" } },
        models: {},
      });
    const context = jobContext(dir);
    const prepared = await prepareStageJob(context, issues.github.client, fake.deps, [
      "accept",
    ]);
    // Like checking out a PR head cut before the extension existed.
    await rm(join(dir, "docs"), { recursive: true });
    const value = await runStageAgent(prepared, writer, sections, defaults, check);
    assert.deepEqual(value, finished);
    assert.match(fake.runs[0]?.prompt ?? "", /\n\nBASE EXTENSION/);
  });
});

describe("the model of a role's run", () => {
  const models = {
    claude: { accept: "sonnet", review: "haiku" },
  };

  /** The `model` each run got, with `"model" in run` false shown as `undefined`. */
  async function modelsOf(
    context: ReturnType<typeof jobContext>,
    configured: typeof models | Record<string, never>,
    roles: readonly StageRole[],
  ) {
    const fake = fakeDeps(roles.map(() => done), {
      tools: {},
      skills: {},
      models: configured,
    });
    const { client } = fakeIssues(fakeIssue()).github;
    const prepared = await prepareStageJob(context, client, fake.deps, ["accept"]);
    for (const role of roles) {
      await runStageAgent(prepared, role, sections, defaults, check);
    }
    return fake.runs.map((run) => {
      assert.equal("model" in run, run.model !== undefined);
      return run.model;
    });
  }

  const reviewer: StageRole = { ...reader, work: "review" };
  const repairer: StageRole = { ...reader, work: "repair" };

  it("follows the role's kind of work, not its skill", async () => {
    const roles = [reader, reviewer, repairer];
    assert.deepEqual(await modelsOf(jobContext(workspace), models, roles), [
      "sonnet",
      "haiku",
      undefined,
    ]);
  });

  it("prefers the Nibfin host's own model for every role", async () => {
    const context = jobContext(workspace, "opus");
    const roles = [reader, reviewer, repairer];
    assert.deepEqual(await modelsOf(context, models, roles), ["opus", "opus", "opus"]);
  });

  it("passes no model when neither the Nibfin host nor the file names one", async () => {
    assert.deepEqual(await modelsOf(jobContext(workspace), {}, [reader]), [undefined]);
  });

  it("keeps the base checkout's model for a resume after the file changes", async () => {
    const dir = await makeCommittedWorkspace("stage-model-base-");
    await mkdir(join(dir, ".nibfin"), { recursive: true });
    const file = join(dir, ".nibfin", "settings.json");
    const configured = (model: string) =>
      writeFile(file, JSON.stringify({ models: { claude: { accept: model } } }));
    await configured("sonnet");
    const fake = fakeDeps([
      async () => {
        await configured("haiku");
        return "Prose only.";
      },
      done,
    ]);
    fake.deps.readNibfinConfig = defaultStageDeps.readNibfinConfig;
    const { client } = fakeIssues(fakeIssue()).github;
    const prepared = await prepareStageJob(jobContext(dir), client, fake.deps, [
      "accept",
    ]);
    assert.deepEqual(await runWriter(prepared), finished);
    assert.deepEqual(
      fake.runs.map((run) => [run.resume, run.model]),
      [
        [undefined, "sonnet"],
        [fakeSession, "sonnet"],
      ],
    );
  });

  it("gives every role its kind of work", () => {
    const roles = [
      investigationRole,
      planRole,
      shapeAuthorRole,
      shapeValidatorRole,
      shapeChoiceRole,
      writerRole,
      acceptorRole,
      reviewerRole,
      repairRole,
    ];
    assert.deepEqual(
      roles.map((role) => role.name),
      scriptedRoles,
    );
    assert.deepEqual(
      roles.map((role) => role.work),
      [
        "scope",
        "scope",
        "shape",
        "shape",
        "shape",
        "deliver",
        "accept",
        "review",
        "repair",
      ],
    );
  });
});

describe("runStageAgent without a resolved skill", () => {
  it("refuses a role whose skill the stage did not resolve", async () => {
    const t = await job(["unused"]);
    const shaper: StageRole = { ...reader, skill: "shape" };
    const run = runStageAgent(t.job, shaper, sections, defaults, check);
    const error = await rejection(run);
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_INPUT_INVALID");
    assert.equal(error.message, "The shape skill was not resolved for Reader");
    assert.deepEqual(t.fake.runs, []);
  });
});

describe("defaultStageDeps", () => {
  it("logs to stdout", (t) => {
    const write = t.mock.method(process.stdout, "write", () => true);
    defaultStageDeps.log("hello");
    assert.deepEqual(write.mock.calls[0]?.arguments, ["hello\n"]);
  });
});

describe("defaultStageDeps tool installs", () => {
  it("installs nothing when no tool is declared", async () => {
    const dir = await makeTempDir("stage-tools-");
    const options = { workspace: dir, cacheDir: join(await makeTempDir("cache-"), "c") };
    assert.deepEqual(await defaultStageDeps.prepareTools({}, options), []);
  });
});
