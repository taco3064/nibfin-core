import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { GitHubClient } from "../github/client.ts";
import { GitHubError } from "../github/errors.ts";
import { fakeGitHub, verifyAfterMerge } from "../github/fake-github.test.ts";
import {
  deliveryOf,
  readDeliveryAt,
  readDeliveryMode,
  timeoutMinutesOf,
} from "./delivery.ts";
import { ConfigError } from "./errors.ts";
import { makeTempDir } from "./fixtures.test.ts";
import { parseNibfinConfig, readNibfinConfig } from "./schema.ts";

const repo = { owner: "o", repo: "r" };
const sha = "0123456789abcdef0123456789abcdef01234567";

let root: string;
let builtInDir: string;
before(async () => {
  root = await makeTempDir("config-delivery-");
  builtInDir = join(root, "skills");
  await mkdir(join(builtInDir, "deliver"), { recursive: true });
  await writeFile(join(builtInDir, "deliver", "SKILL.md"), "# Deliver\n");
});
after(() => rm(root, { recursive: true, force: true }));

function parse(value: unknown) {
  return parseNibfinConfig(JSON.stringify(value), ["deliver"]);
}

function problemsOf(value: unknown): string[] {
  try {
    parse(value);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.code, "CONFIG_INVALID");
    const [heading, ...lines] = error.message.split("\n");
    assert.equal(heading, ".nibfin/settings.json is invalid:");
    return lines.map((line) => line.replace(/^- /, ""));
  }
  assert.fail("expected CONFIG_INVALID");
}

describe("checks", () => {
  it("accepts commands of any language and is absent when not declared", () => {
    const checks = ["go vet ./...", "ruff check ."];
    assert.deepEqual(parse({ checks }).checks, checks);
    assert.equal(Object.hasOwn(parse({}), "checks"), false);
  });

  it("rejects anything but a non-empty array of non-empty strings", () => {
    for (const checks of ["npm run lint", [], {}, null]) {
      assert.deepEqual(problemsOf({ checks }), [
        "$.checks: expected a non-empty array of commands",
      ]);
    }
    assert.deepEqual(problemsOf({ checks: ["a", "", 1] }), [
      "$.checks[1]: expected a non-empty string",
      "$.checks[2]: expected a non-empty string",
    ]);
  });
});

describe("timeoutMinutes", () => {
  it("is taken by every stage, and is 15 where none is set", () => {
    const verify = {
      test: { run: "x", timeoutMinutes: 1 },
      deploy: { workflow: "d.yml", timeoutMinutes: 90 },
      e2e: { workflow: "e.yml" },
    };
    assert.deepEqual(parse({ verify }).verify, verify);
    assert.equal(timeoutMinutesOf(verify.deploy), 90);
    assert.equal(timeoutMinutesOf({}), 15);
  });

  it("must be a whole number of minutes, 1 or more", () => {
    for (const timeoutMinutes of [0, -1, 1.5, "15", null, 2 ** 53]) {
      for (const stage of ["test", "deploy", "e2e"]) {
        const step = { workflow: "a.yml", timeoutMinutes };
        assert.deepEqual(problemsOf({ verify: { [stage]: step } }), [
          `$.verify.${stage}.timeoutMinutes: expected a whole number of minutes, ` +
          "1 or more",
        ]);
      }
    }
  });

  it("is not a form of its own", () => {
    assert.deepEqual(problemsOf({ verify: { test: { timeoutMinutes: 5 } } }),
      ["$.verify.test: expected exactly one of workflow or run"]);
  });
});

describe("waitForCi and verify", () => {
  it("accepts both values of waitForCi", () => {
    assert.equal(parse({ waitForCi: true }).waitForCi, true);
    assert.equal(parse({ waitForCi: false }).waitForCi, false);
  });

  it("accepts each stage alone, all together and both forms", () => {
    const lines = [
      { test: { run: "npm test" } },
      { test: { workflow: "ci.yml" } },
      { deploy: { workflow: "deploy.yml" } },
      { e2e: { run: " ./e2e.sh --all " } },
      { e2e: { workflow: "e2e.yaml" } },
      {
        test: { run: "npm test" },
        deploy: { workflow: "deploy.yml" },
        e2e: { workflow: "e2e.yaml" },
      },
    ];
    for (const verify of lines) {
      assert.deepEqual(parse({ verify }).verify, verify);
    }
  });

  it("rejects a waitForCi that is not a boolean", () => {
    assert.deepEqual(problemsOf({ waitForCi: "true" }), [
      "$.waitForCi: expected true or false, got a string",
    ]);
    assert.deepEqual(problemsOf({ waitForCi: null }), [
      "$.waitForCi: expected true or false, got null",
    ]);
  });

  it("rejects a verify that is empty, not an object or names another stage", () => {
    assert.deepEqual(problemsOf({ verify: [] }), [
      "$.verify: expected an object, got an array",
    ]);
    assert.deepEqual(problemsOf({ verify: {} }), [
      "$.verify: expected at least one of test, deploy, e2e",
    ]);
    assert.deepEqual(problemsOf({ verify: { lint: { run: "x" } } }), [
      "$.verify.lint: unknown key",
    ]);
  });

  it("rejects a stage that does not have exactly one known form", () => {
    const one = "expected exactly one of workflow or run";
    assert.deepEqual(problemsOf({ verify: { test: "npm test" } }), [
      "$.verify.test: expected an object, got a string",
    ]);
    assert.deepEqual(problemsOf({ verify: { test: {} } }), [`$.verify.test: ${one}`]);
    assert.deepEqual(
      problemsOf({ verify: { e2e: { workflow: "e2e.yml", run: "x" } } }),
      [`$.verify.e2e: ${one}`],
    );
    assert.deepEqual(problemsOf({ verify: { test: { run: "x", shell: "sh" } } }), [
      "$.verify.test.shell: unknown key",
    ]);
    assert.deepEqual(problemsOf({ verify: { deploy: { run: "make deploy" } } }), [
      "$.verify.deploy.run: deploy accepts only workflow",
    ]);
  });

  it("rejects a value that is not a non-empty string", () => {
    const verify = { test: { run: "" }, deploy: { workflow: 1 }, e2e: { run: [] } };
    assert.deepEqual(problemsOf({ verify }), [
      "$.verify.test.run: expected a non-empty string",
      "$.verify.deploy.workflow: expected a non-empty string",
      "$.verify.e2e.run: expected a non-empty string",
    ]);
    assert.deepEqual(problemsOf({ verify: { test: { workflow: "" } } }), [
      "$.verify.test.workflow: expected a non-empty string",
    ]);
  });

  it("rejects a workflow that is not a bare workflow file name", () => {
    const names = [
      ".github/workflows/ci.yml",
      "../ci.yml",
      "dir\\ci.yml",
      "ci\0.yml",
      "ci",
      "ci.json",
    ];
    for (const workflow of names) {
      assert.deepEqual(problemsOf({ verify: { test: { workflow } } }), [
        "$.verify.test.workflow: expected a workflow file name in " +
          ".github/workflows/, such as ci.yml",
      ]);
    }
  });

  it("checks verify with waitForCi on, and lists every problem", () => {
    assert.deepEqual(problemsOf({ waitForCi: true, verify: {}, extra: 1 }), [
      "$.extra: unknown key",
      "$.verify: expected at least one of test, deploy, e2e",
    ]);
  });
});

describe("deliveryOf", () => {
  it("verifies after merge without stages when nothing is set", async () => {
    const config = await readNibfinConfig(root, { builtInDir });
    assert.deepEqual(deliveryOf(config), { mode: "verify-after-merge" });
    assert.deepEqual(deliveryOf(parse({})), { mode: "verify-after-merge" });
    assert.deepEqual(deliveryOf(parse({ waitForCi: false })), {
      mode: "verify-after-merge",
    });
  });

  it("gives the declared stages", () => {
    const verify = { test: { run: "npm test" } };
    assert.deepEqual(deliveryOf(parse({ verify })), {
      mode: "verify-after-merge",
      stages: verify,
    });
  });

  it("gives no stages in traditional mode", () => {
    const verify = { test: { run: "npm test" } };
    assert.deepEqual(deliveryOf(parse({ waitForCi: true, verify })), {
      mode: "traditional",
    });
  });
});

describe("readDeliveryAt", () => {
  function answering(answer: () => unknown) {
    const requests: unknown[][] = [];
    const client = {
      request: (...request: unknown[]) => {
        requests.push(request);
        return Promise.resolve().then(() => ({ data: answer() }));
      },
    } as unknown as GitHubClient;
    return { client, requests };
  }

  function failing(status: number) {
    return answering(() => {
      throw Object.assign(new Error("failed"), { status, response: { data: {} } });
    });
  }

  function fileOf(text: string) {
    const content = Buffer.from(text).toString("base64");
    return () => ({ type: "file", encoding: "base64", content });
  }

  const delivery = (client: GitHubClient) =>
    readDeliveryAt(client, repo, sha, { builtInDir });

  function rejectsConfig(client: GitHubClient, message: RegExp) {
    return assert.rejects(delivery(client), (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.code, "CONFIG_INVALID");
      assert.match(error.message, message);
      return true;
    });
  }

  it("reads the file at the commit", async () => {
    const verify = { deploy: { workflow: "deploy.yml" } };
    const skills = { deliver: { mode: "extend", path: "deliver.md" } };
    const { client, requests } = answering(fileOf(JSON.stringify({ skills, verify })));
    assert.deepEqual(await delivery(client), {
      mode: "verify-after-merge",
      stages: verify,
    });
    assert.deepEqual(requests, [
      [
        "GET /repos/{owner}/{repo}/contents/{path}",
        {
          ...repo,
          path: ".nibfin/settings.json",
          ref: sha,
          request: { absent404: true },
        },
      ],
    ]);
  });

  it("accepts the built-in skills of Core by default", async () => {
    const { client } = answering(fileOf('{"waitForCi": true}'));
    assert.deepEqual(await readDeliveryAt(client, repo, sha), { mode: "traditional" });
  });

  const notFound = () => {
    throw Object.assign(new Error("failed"), { status: 404, response: { data: {} } });
  };

  /** Answers the reads in turn, the last answer for any further one. */
  function inTurn(...answers: (() => unknown)[]) {
    let next = 0;
    return answering(() => answers[Math.min(next++, answers.length - 1)]());
  }

  const pathsOf = (requests: unknown[][]) =>
    requests.map(([, parameters]) => (parameters as { path: string }).path);
  const bothPaths = [".nibfin/settings.json", ".nibfin.json"];

  it("gives the defaults when neither the file nor the old one is there", async () => {
    const { client, requests } = inTurn(notFound);
    assert.deepEqual(await delivery(client), { mode: "verify-after-merge" });
    assert.deepEqual(pathsOf(requests), bothPaths);
  });

  it("rejects a repository with only the old file, whatever it is", async () => {
    for (const old of [fileOf('{"waitForCi": true}'), () => []]) {
      const { client, requests } = inTurn(notFound, old);
      await rejectsConfig(
        client,
        /^\.nibfin\.json in .* is no longer read; move it to \.nibfin\/settings\.json\.$/,
      );
      assert.deepEqual(pathsOf(requests), bothPaths);
    }
  });

  it("never takes a failed read of the old file for the defaults", async () => {
    const { client } = inTurn(notFound, () => {
      throw Object.assign(new Error("failed"), { status: 500, response: { data: {} } });
    });
    await assert.rejects(delivery(client), (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.code, "GITHUB_READ_FAILED");
      return true;
    });
  });

  it("rejects what is not a regular file", async () => {
    for (const data of [[], { type: "symlink" }, { type: "submodule" }]) {
      await rejectsConfig(answering(() => data).client, /is not a regular file$/);
    }
  });

  it("rejects a file too large to read", async () => {
    const data = { type: "file", encoding: "none", content: "" };
    await rejectsConfig(answering(() => data).client, /is too large to read$/);
  });

  it("rejects a file a Job would reject", async () => {
    const { client } = answering(fileOf('{"waitForCi": true, "verify": {}}'));
    await rejectsConfig(client, /\$\.verify: expected at least one of/);
  });

  it("never takes a failed read for a setting", async () => {
    await assert.rejects(delivery(failing(500).client), (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.code, "GITHUB_READ_FAILED");
      return true;
    });
  });
});

describe("readDeliveryMode", () => {
  it("reads the mode of the default branch's file", async () => {
    const github = fakeGitHub({
      "GET /repos/acme/app": { data: { default_branch: "trunk" } },
    });
    verifyAfterMerge(github);
    assert.equal(
      await readDeliveryMode(github.client, { owner: "acme", repo: "app" }),
      "verify-after-merge",
    );
    assert.equal(github.calls.at(-1)?.query.get("ref"), "trunk");
  });
});
