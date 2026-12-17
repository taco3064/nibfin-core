import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeToken } from "../github/fake-github.test.ts";
import {
  isAgentContext,
  parseJobOptions,
  readFinishContext,
  readJobContext,
} from "./context.ts";
import { StageError } from "./errors.ts";

const workspace = resolve("/jobs/workspace");
const env = {
  NIBFIN_GITHUB_TOKEN: fakeToken,
  NIBFIN_AGENT_HOME: resolve("/login/claude"),
  NIBFIN_WORKSPACE: workspace,
  NIBFIN_TOOL_CACHE: resolve("/cache"),
};
const args = ["--stage", "shape", "--repo", "acme/app.js", "--issue", "7"];
const withProvider = [...args, "--provider", "claude"];

function inputError(run: () => unknown, message: string) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_INPUT_INVALID");
    assert.equal(error.message, message);
    assert.ok(!error.message.includes(fakeToken));
    return true;
  });
}

describe("readJobContext", () => {
  it("reads the options and the environment", () => {
    assert.deepEqual(readJobContext(withProvider, env), {
      repo: { owner: "acme", repo: "app.js" },
      issue: 7,
      provider: "claude",
      token: fakeToken,
      agentHome: env.NIBFIN_AGENT_HOME,
      workspace,
      toolCache: env.NIBFIN_TOOL_CACHE,
    });
  });

  it("ignores NIBFIN_ACTOR_* and reads the memory requirement", () => {
    const withActor = { ...env, NIBFIN_ACTOR_ID: "x", NIBFIN_MEMORY_REQUIRED: "3g" };
    const context = readJobContext(withProvider, withActor);
    assert.equal(context.memoryRequired, 3 * 1024 ** 3);
    assert.equal("actor" in context, false);
  });

  it("accepts the test provider scripted without naming it in errors", () => {
    for (const stage of ["scope", "shape", "deliver", "review", "repair"]) {
      const options = ["--stage", stage, "--repo", "a/b", "--issue", "1"];
      const context = readJobContext([...options, "--provider", "scripted"], env);
      assert.equal(context.provider, "scripted");
    }
    const unknown = ["--repo", "a/b", "--issue", "1", "--provider", "Scripted"];
    assert.throws(
      () => readJobContext(unknown, env),
      (error: unknown) =>
        error instanceof StageError && !/scripted/i.test(error.message),
    );
  });

  it("takes an optional model", () => {
    const context = readJobContext([...withProvider, "--model", "sonnet"], env);
    assert.equal(context.model, "sonnet");
  });

  const deliver = ["--stage", "deliver", "--repo", "a/b", "--issue", "1"];
  const deliverArgs = [...deliver, "--provider", "claude"];
  const runEnv = {
    ...env,
    NIBFIN_NEXT_FILE: resolve("/jobs/next.json"),
  };

  it("reads the Deliver reason and the next-action file", () => {
    const context = readJobContext([...deliverArgs, "--reason", "review"], runEnv);
    assert.equal(context.reason, "review");
    assert.equal(context.nextFile, runEnv.NIBFIN_NEXT_FILE);
    const plain = readJobContext(deliverArgs, env);
    for (const field of ["reason", "nextFile"]) {
      assert.ok(!Object.hasOwn(plain, field), field);
    }
  });

  for (const [name, options, change, message] of [
    [
      "a reason for another stage",
      [...withProvider, "--reason", "review"],
      {},
      "--reason is only valid with --stage deliver",
    ],
    [
      "an unknown reason",
      [...deliverArgs, "--reason", "flaky"],
      {},
      "--reason must be one of ci-failure, review, cd-failure, conflict",
    ],
    [
      "a relative next file",
      deliverArgs,
      { NIBFIN_NEXT_FILE: "next.json" },
      "NIBFIN_NEXT_FILE must be an absolute path",
    ],
    [
      "a next file in the workspace",
      deliverArgs,
      { NIBFIN_NEXT_FILE: join(workspace, "next.json") },
      "NIBFIN_NEXT_FILE must be outside NIBFIN_WORKSPACE",
    ],
    [
      "the workspace as next file",
      deliverArgs,
      { NIBFIN_NEXT_FILE: workspace },
      "NIBFIN_NEXT_FILE must be outside NIBFIN_WORKSPACE",
    ],
  ] as const) {
    it(`rejects ${name}`, () => {
      inputError(() => readJobContext(options, { ...env, ...change }), message);
    });
  }

  for (const [name, options, message] of [
    ["a missing repo", ["--issue", "1", "--provider", "claude"], "--repo is missing"],
    ["a bad repo", ["--repo", "acme", "--issue", "1"], "--repo must be <owner>/<repo>"],
    ["a missing issue", ["--repo", "a/b"], "--issue is missing"],
    [
      "a zero issue",
      ["--repo", "a/b", "--issue", "0"],
      "--issue must be a positive integer",
    ],
    [
      "an unsafe issue",
      ["--repo", "a/b", "--issue", "99999999999999999"],
      "--issue must be a positive integer",
    ],
    ["a missing provider", ["--repo", "a/b", "--issue", "1"], "--provider is missing"],
    [
      "an unknown provider",
      ["--repo", "a/b", "--issue", "1", "--provider", "gpt"],
      "--provider must be one of claude",
    ],
    [
      "a provider that is no longer supported",
      ["--repo", "a/b", "--issue", "1", "--provider", "codex"],
      "--provider must be one of claude",
    ],
    [
      "a blank model",
      ["--repo", "a/b", "--issue", "1", "--provider", "claude", "--model", " "],
      "--model is missing",
    ],
  ] as const) {
    it(`rejects ${name}`, () => {
      inputError(() => readJobContext(options, env), message);
    });
  }

  for (const [name, change, message] of [
    [
      "a missing token",
      { NIBFIN_GITHUB_TOKEN: undefined },
      "NIBFIN_GITHUB_TOKEN is missing",
    ],
    ["a blank token", { NIBFIN_GITHUB_TOKEN: " " }, "NIBFIN_GITHUB_TOKEN is missing"],
    [
      "a memory requirement without a unit we know",
      { NIBFIN_MEMORY_REQUIRED: "3x" },
      "NIBFIN_MEMORY_REQUIRED must be a number with b, k, m or g",
    ],
    [
      "a relative agent home",
      { NIBFIN_AGENT_HOME: "home" },
      "NIBFIN_AGENT_HOME must be an absolute path",
    ],
    [
      "a missing workspace",
      { NIBFIN_WORKSPACE: undefined },
      "NIBFIN_WORKSPACE is missing",
    ],
    [
      "a relative tool cache",
      { NIBFIN_TOOL_CACHE: "cache" },
      "NIBFIN_TOOL_CACHE must be an absolute path",
    ],
  ] as const) {
    it(`rejects ${name}`, () => {
      inputError(() => readJobContext(withProvider, { ...env, ...change }), message);
    });
  }
});

describe("readFinishContext", () => {
  const finish = ["--stage", "finish", "--repo", "acme/app", "--issue", "7"];

  it("reads only the repository, Issue, token and next-action file", () => {
    const context = readFinishContext(finish, env);
    assert.deepEqual(context, {
      repo: { owner: "acme", repo: "app" },
      issue: 7,
      token: fakeToken,
    });
    assert.equal(isAgentContext(context), false);
    assert.equal(isAgentContext(readJobContext(withProvider, env)), true);
    const next = resolve("/out/next.json");
    const runEnv = {
      NIBFIN_GITHUB_TOKEN: fakeToken,
      NIBFIN_NEXT_FILE: next,
    };
    assert.deepEqual(readFinishContext(finish, runEnv), {
      repo: { owner: "acme", repo: "app" },
      issue: 7,
      token: fakeToken,
      nextFile: next,
    });
  });

  for (const name of ["provider", "model", "reason"]) {
    it(`rejects --${name}`, () => {
      inputError(
        () => readFinishContext([...finish, `--${name}`, "x"], env),
        `--${name} is not valid with --stage finish`,
      );
    });
  }

  it("rejects a missing token and a relative next file", () => {
    inputError(() => readFinishContext(finish, {}), "NIBFIN_GITHUB_TOKEN is missing");
    inputError(
      () => readFinishContext(finish, { ...env, NIBFIN_NEXT_FILE: "next.json" }),
      "NIBFIN_NEXT_FILE must be an absolute path",
    );
  });
});

describe("parseJobOptions", () => {
  it("reads each known option once", () => {
    assert.deepEqual(parseJobOptions(["--stage", "shape", "--model", "x"]), {
      stage: "shape",
      model: "x",
    });
  });

  for (const [name, options, message] of [
    ["an unknown option", ["--force", "1"], '"--force" is not a known option'],
    ["a bare value", ["shape"], '"shape" is not a known option'],
    ["a missing value", ["--issue"], "--issue needs a value"],
    ["an option as value", ["--issue", "--repo"], "--issue needs a value"],
    [
      "a repeated option",
      ["--issue", "1", "--issue", "2"],
      "--issue is given more than once",
    ],
  ] as const) {
    it(`rejects ${name}`, () => {
      inputError(() => parseJobOptions(options), message);
    });
  }
});

describe("readJobContext with a Proposal", () => {
  const file = fileURLToPath(import.meta.url);
  const set = {
    ...env,
    NIBFIN_PROPOSAL_FILE: file,
    NIBFIN_PROPOSAL_VERSION: "4",
  };
  const read = (variables: NodeJS.ProcessEnv) => () =>
    readJobContext(withProvider, variables);

  it("reads the file and version", () => {
    assert.deepEqual(read(set)().proposal, { file, version: 4 });
    assert.equal("proposal" in read(env)(), false);
  });

  it("needs both, a file outside the workspace and a positive version", () => {
    inputError(read({ ...env, NIBFIN_PROPOSAL_VERSION: "4" }),
      "NIBFIN_PROPOSAL_FILE is missing");
    inputError(read({ ...env, NIBFIN_PROPOSAL_FILE: file }),
      "NIBFIN_PROPOSAL_VERSION is missing");
    inputError(read({ ...set, NIBFIN_PROPOSAL_FILE: "proposal.md" }),
      "NIBFIN_PROPOSAL_FILE must be an absolute path");
    inputError(
      read({ ...set, NIBFIN_PROPOSAL_FILE: join(workspace, "proposal.md") }),
      "NIBFIN_PROPOSAL_FILE must be outside NIBFIN_WORKSPACE");
    for (const missing of [resolve("/no/such/file"), resolve("/")]) {
      inputError(read({ ...set, NIBFIN_PROPOSAL_FILE: missing }),
        "NIBFIN_PROPOSAL_FILE names no file");
    }
    inputError(read({ ...set, NIBFIN_PROPOSAL_VERSION: "0" }),
      "NIBFIN_PROPOSAL_VERSION must be a positive integer");
  });
});
