import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AgentError } from "../agent/index.ts";
import type { JsonRecord } from "../agent/json.ts";
import { rejection } from "../github/fake-github.test.ts";
import {
  defaultStageDeps,
  prepareStageJob,
  runStageAgent,
  type StageJob,
} from "./agent.ts";
import { parseWriterResult, writerRole } from "./deliver-roles.ts";
import { StageError } from "./errors.ts";
import {
  agentResult,
  fakeDeps,
  fakeIssue,
  fakeIssues,
  jobContext,
  makeCommittedWorkspace,
  seedComment,
} from "./fake-job.test.ts";
import { reviewerRole } from "./review-roles.ts";
import { parseScript, runScripted } from "./scripted.ts";
import { parseValidatorResult, shapeValidatorRole } from "./shape-roles.ts";

const sections = [{ title: "Task", body: "Do it." }];
const approved = { outcome: "approved" };
const done = { outcome: "done" };
const reset = "2026-11-28T10:00:00Z";
const runFailed = { code: "AGENT_RUN_FAILED" };
const limit = (at?: unknown) => ({ code: "AGENT_USAGE_LIMIT", reset: at });

/** An Issue body with `value` as its script block. */
function scripted(value: unknown, fence = "```"): string {
  const block = [`${fence}nibfin-script`, JSON.stringify(value), fence];
  return ["The widget must exist.", "", ...block].join("\n");
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

/** A workspace with the commit identity Core sets before the Writer runs. */
async function writerWorkspace(prefix: string): Promise<string> {
  const dir = await makeCommittedWorkspace(prefix);
  git(dir, "config", "user.name", "Nibfin Test");
  git(dir, "config", "user.email", "test@example.invalid");
  return dir;
}

async function scriptedJob(body: string | null, dir?: string) {
  const workspace = dir ?? (await makeCommittedWorkspace("scripted-"));
  const issues = fakeIssues(fakeIssue({ body }));
  const fake = fakeDeps([new Error("No CLI may run for scripted")]);
  const context = jobContext(workspace, "sonnet", "scripted");
  const skills = [writerRole.skill, reviewerRole.skill, shapeValidatorRole.skill];
  const job = await prepareStageJob(context, issues.github.client, fake.deps, skills);
  return { issues, fake, job, workspace };
}

function inputError(error: unknown, reason: RegExp): void {
  assert.ok(error instanceof StageError);
  assert.equal(error.code, "STAGE_INPUT_INVALID");
  assert.match(error.message, /^The nibfin-script block is invalid: /);
  assert.match(error.message, reason);
}

describe("parseScript", () => {
  it("finds no script in a body without a nibfin-script block", () => {
    assert.equal(parseScript("```json\n{}\n```\nText."), undefined);
    assert.equal(parseScript("```nibfin-script\n{}"), undefined);
  });

  it("reads every field of a role entry, also in a longer fence", () => {
    const body = scripted(
      {
        "deliver-writer": {
          delay: 3,
          result: { outcome: "done" },
          files: { "docs/a.md": "A\n", "b.txt": "" },
        },
        "pr-review": { fail: limit(reset) },
        repair: { fail: { code: "AGENT_RUN_FAILED" } },
        "shape-author": {},
      },
      "````",
    );
    assert.deepEqual(
      parseScript(body),
      new Map<string, unknown>([
        [
          "deliver-writer",
          {
            delay: 3,
            result: { outcome: "done" },
            files: [
              ["docs/a.md", "A\n"],
              ["b.txt", ""],
            ],
          },
        ],
        [
          "pr-review",
          { delay: 0, fail: { code: "AGENT_USAGE_LIMIT", reset } },
        ],
        ["repair", { delay: 0, fail: { code: "AGENT_RUN_FAILED" } }],
        ["shape-author", { delay: 0 }],
      ]),
    );
  });

  for (const [name, body, reason] of [
    [
      "two blocks",
      `${scripted({})}\n\n${scripted({})}`,
      /the Issue body has 2 nibfin-script blocks; it may have one$/,
    ],
    ["text that is not JSON", "```nibfin-script\nrepair: {}\n```", /it is not JSON$/],
    ["a list", scripted([]), /a JSON object keyed by role name$/],
    ["an unknown role", scripted({ writer: {} }), /"writer" is not a role \(scope-/],
    ["a provider key", scripted({ provider: "claude" }), /"provider" is not a role/],
    ["a number entry", scripted({ repair: 1 }), /"repair" must be an object/],
    [
      "a provider field",
      scripted({ repair: { provider: "claude" } }),
      /"repair" has the unknown field "provider"$/,
    ],
    [
      "files for a role other than the Writer",
      scripted({ "deliver-acceptor": { files: {} } }),
      /"deliver-acceptor" has the unknown field "files"$/,
    ],
    [
      "a fractional delay",
      scripted({ repair: { delay: 1.5 } }),
      /"repair"\.delay must be a whole number of seconds from 0 to 3600$/,
    ],
    ["a negative delay", scripted({ repair: { delay: -1 } }), /delay must be a whole/],
    ["a delay over an hour", scripted({ repair: { delay: 3601 } }), /delay must be/],
    ["a text delay", scripted({ repair: { delay: "5" } }), /delay must be a whole/],
    [
      "both result and fail",
      scripted({ repair: { result: {}, fail: runFailed } }),
      /"repair" sets both result and fail$/,
    ],
    ["a list result", scripted({ repair: { result: [] } }), /result must be an object$/],
    ["a text fail", scripted({ repair: { fail: "x" } }), /fail must be an object$/],
    [
      "an unknown fail field",
      scripted({ repair: { fail: { code: "AGENT_RUN_FAILED", exit: 2 } } }),
      /"repair"\.fail has the unknown field "exit"$/,
    ],
    [
      "a login failure",
      scripted({ repair: { fail: { code: "AGENT_LOGIN_REQUIRED" } } }),
      /fail\.code must be one of AGENT_RUN_FAILED, AGENT_USAGE_LIMIT$/,
    ],
    [
      "a reset for a run failure",
      scripted({ repair: { fail: { ...runFailed, reset } } }),
      /fail\.reset is only valid with AGENT_USAGE_LIMIT$/,
    ],
    [
      "a reset that is not UTC",
      scripted({ repair: { fail: limit("2026-11-28 10:00") } }),
      /fail\.reset must be a UTC time like 2026-01-02T03:04:05Z$/,
    ],
    [
      "a reset on a day that does not exist",
      scripted({ repair: { fail: limit("2026-02-30T00:00:00Z") } }),
      /fail\.reset must be a UTC time/,
    ],
    [
      "a reset in month 13",
      scripted({ repair: { fail: limit("2026-13-01T00:00:00Z") } }),
      /fail\.reset must be a UTC time/,
    ],
    [
      "a reset that is not text",
      scripted({ repair: { fail: limit(1) } }),
      /fail\.reset must be a UTC time/,
    ],
    [
      "files that are not an object",
      scripted({ "deliver-writer": { files: ["a"] } }),
      /files must be an object of paths and contents$/,
    ],
    [
      "content that is not text",
      scripted({ "deliver-writer": { files: { "a.txt": 1 } } }),
      /files\["a\.txt"\] must be a string$/,
    ],
    [
      "a file and a file below it",
      scripted({ "deliver-writer": { files: { a: "", "a/b": "" } } }),
      /files has both a and a\/b$/,
    ],
  ] as const) {
    it(`rejects ${name}`, () => {
      inputError(rejectionOf(() => parseScript(body)), reason);
    });
  }

  const unsafe = ["../x", "/etc/x", "a//b", "a/./b", "a/../b", ".git/config", "a/.git/x"];
  for (const path of [...unsafe, "a\0b", ""]) {
    it(`rejects the Writer path ${JSON.stringify(path)}`, () => {
      const body = scripted({ "deliver-writer": { files: { [path]: "x" } } });
      inputError(rejectionOf(() => parseScript(body)), /outside the workspace$/);
    });
  }
});

function validate(job: StageJob) {
  return runStageAgent(job, shapeValidatorRole, sections, approved, parseValidatorResult);
}

/** A check that takes the value as it is, to see what the scripted run returned. */
const asReturned = (value: unknown) => value as JsonRecord;

function write(job: StageJob) {
  return runStageAgent(job, writerRole, sections, done, parseWriterResult);
}

function rejectionOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("runStageAgent with the scripted provider", () => {
  it("returns the role's default result without running any CLI", async () => {
    const t = await scriptedJob(null);
    assert.deepEqual(await validate(t.job), approved);
    assert.deepEqual(t.fake.runs, []);
    assert.deepEqual(t.fake.sleeps, []);
    assert.deepEqual(t.fake.logs, ["Scripted agent: Shape Validator (default)"]);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  it("returns the scripted result as written and waits its delay", async () => {
    const result = { outcome: "changes-required", findings: ["Name the file."] };
    const body = scripted({ "shape-validator": { delay: 2, result } });
    const t = await scriptedJob(body);
    assert.deepEqual(await validate(t.job), result);
    assert.deepEqual(t.fake.sleeps, [2000]);
    assert.deepEqual(t.fake.logs, ["Scripted agent: Shape Validator (scripted)"]);
  });

  it("does not wait for a zero delay or a role the script does not name", async () => {
    const body = scripted({ "shape-validator": { delay: 0 }, repair: { delay: 9 } });
    const t = await scriptedJob(body);
    await validate(t.job);
    assert.deepEqual(t.fake.sleeps, []);
  });

  it("gives a scripted review without reviewedHead the pinned head", async () => {
    const head = "a".repeat(40);
    const problems = { outcome: "problems", problems: ["x"] };
    const body = scripted({ "pr-review": { result: problems } });
    const t = await scriptedJob(body);
    const defaults = { outcome: "clean", reviewedHead: head };
    const check = asReturned;
    const message = await runStageAgent(t.job, reviewerRole, sections, defaults, check);
    assert.deepEqual(message, { ...problems, reviewedHead: head });
    const other = "b".repeat(40);
    const clean = { outcome: "clean", reviewedHead: other };
    const u = await scriptedJob(scripted({ "pr-review": { result: clean } }));
    const own = await runStageAgent(u.job, reviewerRole, sections, defaults, check);
    assert.equal(own.reviewedHead, other);
  });

  it("reads the Issue body fresh for every run", async () => {
    const t = await scriptedJob(null);
    const defaults = { outcome: "approved" };
    await runStageAgent(t.job, shapeValidatorRole, sections, defaults, asReturned);
    const blocked = { outcome: "blocked" };
    t.issues.main.body = scripted({ "shape-validator": { result: blocked } });
    const check = asReturned;
    const role = shapeValidatorRole;
    const message = await runStageAgent(t.job, role, sections, defaults, check);
    assert.deepEqual(message, blocked);
  });

  it("fails like a CLI run failure", async () => {
    const body = scripted({ "shape-validator": { delay: 1, fail: runFailed } });
    const t = await scriptedJob(body);
    const error = await rejection(
      validate(t.job),
    );
    assert.ok(error instanceof AgentError);
    assert.equal(error.code, "AGENT_RUN_FAILED");
    assert.equal(error.exitCode, 1);
    const message = "Scripted agent failed with exit code 1, as its script says";
    assert.equal(error.message, message);
    assert.deepEqual(t.fake.sleeps, [1000]);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  it("stops at a usage limit with and without its reset", async () => {
    const reset = "2026-11-28T10:00:00Z";
    const withReset = scripted({
      "shape-validator": { fail: { code: "AGENT_USAGE_LIMIT", reset } },
    });
    const t = await scriptedJob(withReset);
    const error = await rejection(
      validate(t.job),
    );
    assert.ok(error instanceof AgentError);
    assert.equal(error.code, "AGENT_USAGE_LIMIT");
    assert.equal(error.usageLimitReset, reset);
    assert.equal(
      error.message,
      `Scripted agent stopped at its usage limit (exit code 1); it resets at ${reset}. ` +
        "Remove the pending label after that time to continue.",
    );
    const without = scripted({ "shape-validator": { fail: limit() } });
    const u = await scriptedJob(without);
    const other = await rejection(
      validate(u.job),
    );
    assert.ok(other instanceof AgentError);
    assert.equal(other.usageLimitReset, undefined);
    assert.match(other.message, /the CLI did not report when it resets/);
  });

  it("counts as logged in: it resolves a login comment, never adds one", async () => {
    const t = await scriptedJob(null);
    seedComment(t.issues, t.issues.main, "<!-- nibfin:agent-login -->\nLogin expired.");
    await validate(t.job);
    const [comment] = t.issues.marked("agent-login");
    assert.match(comment.body, /Resolved: the agent login works again\./);
    const body = scripted({ "shape-validator": { fail: { code: "AGENT_RUN_FAILED" } } });
    const u = await scriptedJob(body);
    await rejection(validate(u.job));
    assert.deepEqual(u.issues.marked("agent-login"), []);
  });

  it("holds a read-only role to a clean workspace", async () => {
    const dir = await makeCommittedWorkspace("scripted-dirty-");
    await writeFile(join(dir, "left.txt"), "x");
    const t = await scriptedJob(null, dir);
    const error = await rejection(
      validate(t.job),
    );
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_WORKSPACE_MODIFIED");
    assert.deepEqual(t.fake.logs, []);
  });

  it("stops on an invalid script before acting", async () => {
    const dir = await writerWorkspace("scripted-invalid-");
    const head = git(dir, "rev-parse", "HEAD");
    const body = scripted({ "deliver-writer": { files: { "a.txt": "x" } }, nobody: {} });
    const t = await scriptedJob(body, dir);
    const error = await rejection(write(t.job));
    inputError(error, /"nobody" is not a role/);
    assert.equal(git(dir, "rev-parse", "HEAD"), head);
    assert.equal(git(dir, "status", "--porcelain"), "");
  });

  it("leaves the script to the CLI under another provider", async () => {
    const body = scripted({ "shape-validator": { delay: 5 } });
    const issues = fakeIssues(fakeIssue({ body }));
    const fake = fakeDeps([agentResult(approved)]);
    const dir = await makeCommittedWorkspace("scripted-cli-");
    const job = await prepareStageJob(jobContext(dir), issues.github.client, fake.deps, [
      "shape",
    ]);
    const message = await validate(job);
    assert.deepEqual(message, approved);
    assert.equal(fake.runs.length, 1);
    assert.deepEqual(fake.sleeps, []);
  });

  it("takes the retry path for an invalid scripted result", async () => {
    const invalid = { outcome: "changes-required", findings: [] };
    const body = scripted({ "shape-validator": { delay: 3, result: invalid } });
    const t = await scriptedJob(body);
    const error = await rejection(validate(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_RESULT_INVALID");
    assert.equal(
      error.message,
      [
        "The agent result is invalid: findings is required for outcome " +
          '"changes-required".',
        "Asked once in the same session for a valid result, it is still invalid: " +
          'findings is required for outcome "changes-required".',
        "Final message:",
        JSON.stringify(invalid),
        "Structured result:",
        JSON.stringify(invalid, null, 2),
      ].join("\n"),
    );
    // The continued run returns the same value without waiting again.
    assert.deepEqual(t.fake.sleeps, [3000]);
    assert.deepEqual(t.fake.logs, [
      "Scripted agent: Shape Validator (scripted)",
      "Shape Validator: The agent result is invalid: findings is required for outcome " +
        '"changes-required".',
      "Shape Validator: asking the same session once for a valid result",
      "Scripted agent: Shape Validator (scripted, continued)",
    ]);
  });

  it("does not write again when it continues", async () => {
    const dir = await writerWorkspace("scripted-continued-");
    const body = scripted({ "deliver-writer": { result: { outcome: "pass" } } });
    const t = await scriptedJob(body, dir);
    const error = await rejection(write(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_RESULT_INVALID");
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "2\n");
  });
});

describe("the scripted Writer", () => {
  it("commits the default file naming the Issue", async () => {
    const dir = await writerWorkspace("scripted-writer-");
    const t = await scriptedJob(null, dir);
    assert.deepEqual(await write(t.job), { ...done, replies: [] });
    assert.equal(
      await readFile(join(dir, "scripted", "issue-1.md"), "utf8"),
      "Scripted change for Issue #1.\n",
    );
    assert.equal(git(dir, "log", "-1", "--format=%s"), "Apply the scripted change\n");
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "2\n");
  });

  it("writes the scripted files and commits only a change", async () => {
    const dir = await writerWorkspace("scripted-files-");
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs", "old.md"), "old\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "docs");
    const files = { "docs/old.md": "new\n", "src/deep/new.txt": "new\n" };
    const body = scripted({ "deliver-writer": { files } });
    const t = await scriptedJob(body, dir);
    await write(t.job);
    assert.equal(await readFile(join(dir, "docs", "old.md"), "utf8"), "new\n");
    const created = await readFile(join(dir, "src", "deep", "new.txt"), "utf8");
    assert.equal(created, "new\n");
    const changed = git(dir, "show", "--name-only", "--format=", "HEAD");
    assert.equal(changed, "docs/old.md\nsrc/deep/new.txt\n");
    // A redo writes the same content again and makes no second commit.
    await write(t.job);
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "3\n");
  });

  it("writes nothing for an empty files object", async () => {
    const dir = await writerWorkspace("scripted-empty-");
    const t = await scriptedJob(scripted({ "deliver-writer": { files: {} } }), dir);
    await write(t.job);
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1\n");
    assert.equal(git(dir, "status", "--porcelain"), "");
  });

  it("fails before it writes", async () => {
    const dir = await writerWorkspace("scripted-writer-fail-");
    const body = scripted({ "deliver-writer": { fail: { code: "AGENT_RUN_FAILED" } } });
    const t = await scriptedJob(body, dir);
    await rejection(write(t.job));
    assert.equal(git(dir, "status", "--porcelain"), "");
  });

  for (const [name, prepare, path, reason] of [
    [
      "a symlinked directory",
      (dir: string) => symlink("/tmp", join(dir, "out")),
      "out/x.txt",
      /"out" in "out\/x\.txt" is not a plain directory$/,
    ],
    [
      "a symlinked file",
      (dir: string) => symlink("/etc/hostname", join(dir, "host")),
      "host",
      /"host" in "host" is not a plain file$/,
    ],
    [
      "a file used as a directory",
      (dir: string) => writeFile(join(dir, "plain"), "x"),
      "plain/x.txt",
      /"plain" in "plain\/x\.txt" is not a plain directory$/,
    ],
    [
      "a directory used as a file",
      (dir: string) => mkdir(join(dir, "folder")),
      "folder",
      /"folder" in "folder" is not a plain file$/,
    ],
  ] as const) {
    it(`refuses a path through ${name} and writes no file`, async () => {
      const dir = await writerWorkspace("scripted-unsafe-");
      await prepare(dir);
      const files = { "first.txt": "x", [path]: "y" };
      const t = await scriptedJob(scripted({ "deliver-writer": { files } }), dir);
      const error = await rejection(
        write(t.job),
      );
      inputError(error, reason);
      await assert.rejects(stat(join(dir, "first.txt")));
      assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1\n");
    });
  }

  it("reports a Git failure, such as an ignored path", async () => {
    const dir = await writerWorkspace("scripted-ignored-");
    await writeFile(join(dir, ".gitignore"), "cache/\n");
    git(dir, "add", ".gitignore");
    git(dir, "commit", "-qm", "ignore");
    const body = scripted({ "deliver-writer": { files: { "cache/x": "x" } } });
    const t = await scriptedJob(body, dir);
    const error = await rejection(write(t.job));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_GIT_FAILED");
  });
});

describe("defaultStageDeps", () => {
  it("runs the scripted provider in process and waits with a real timer", async () => {
    assert.equal(defaultStageDeps.runScripted, runScripted);
    const started = Date.now();
    await defaultStageDeps.sleep(20);
    assert.ok(Date.now() - started >= 15);
  });
});
