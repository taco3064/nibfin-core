import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { failure, fakeGitHub, type Route } from "../github/fake-github.test.ts";
import type { ActingClient } from "../github/index.ts";
import { type ActionDeps, defaultActionDeps, runAction } from "./run.ts";

async function capture(deps: ActionDeps) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAction(
    {
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => err.push(text) },
    },
    deps,
  );
  return { code, stdout: out.join(""), stderr: err.join("") };
}

/** Deps whose connect hands out `client` and logs one line through the Action's log. */
function depsFor(client: ActingClient, env: Record<string, string>) {
  const tokens: string[] = [];
  const deps: ActionDeps = {
    env,
    connect: (token, log) => {
      tokens.push(token);
      log("GET /user");
      return Promise.resolve(client);
    },
  };
  return { deps, tokens };
}

describe("runAction repository-dispatch", () => {
  const dispatchEnv = {
    INPUT_TOKEN: "secret-token",
    INPUT_COMMAND: "repository-dispatch",
    INPUT_REPOSITORY: "acme/e2e",
    "INPUT_EVENT-TYPE": "issue-delivered",
    INPUT_PAYLOAD: '{"repository": "acme/app", "issue": 7}',
  };
  const path = "POST /repos/acme/e2e/dispatches";

  function dispatchWorld(route: Route = { status: 204 }) {
    const github = fakeGitHub({ [path]: route });
    return { github, ...depsFor(github.client, dispatchEnv) };
  }

  it("sends the event with its payload and exits 0", async () => {
    const world = dispatchWorld();
    const result = await capture(world.deps);
    assert.deepEqual(result, {
      code: 0,
      stdout: "GET /user\nSent issue-delivered to acme/e2e\n",
      stderr: "",
    });
    assert.deepEqual(world.tokens, ["secret-token"]);
    assert.deepEqual(
      world.github.writes().map((call) => call.body),
      [
        {
          event_type: "issue-delivered",
          client_payload: { repository: "acme/app", issue: 7 },
        },
      ],
    );
  });

  it("exits 1 with the failure after the retries, never the payload", async () => {
    const world = dispatchWorld(failure(422));
    const result = await capture(world.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: GITHUB_WRITE_REJECTED: /);
    assert.equal(world.github.writes().length, 4);
    for (const text of [result.stdout, result.stderr]) {
      assert.ok(!text.includes("secret-token"));
      assert.ok(!text.includes("acme/app"));
    }
  });

  it("exits 1 on invalid input before it connects", async () => {
    const world = dispatchWorld();
    const env = { ...world.deps.env, INPUT_PAYLOAD: "[]" };
    const result = await capture({ ...world.deps, env });
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr: "nibfin: STAGE_INPUT_INVALID: INPUT_PAYLOAD must be a JSON object\n",
    });
    assert.deepEqual(world.tokens, []);
  });
});

describe("runAction unknown command", () => {
  it("exits 1 naming the input, never its value, before it connects", async () => {
    const github = fakeGitHub();
    const { deps, tokens } = depsFor(github.client, { INPUT_COMMAND: "wake" });
    assert.deepEqual(await capture(deps), {
      code: 1,
      stdout: "",
      stderr:
        "nibfin: STAGE_INPUT_INVALID: INPUT_COMMAND must be one of " +
        "repository-dispatch\n",
    });
    assert.deepEqual(tokens, []);
  });
});

describe("defaultActionDeps", () => {
  it("reads the process environment", () => {
    assert.equal(defaultActionDeps.env, process.env);
  });

  it("connects with Core's client, which reads the token's user", async () => {
    const fetches: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (input) => {
      fetches.push(input instanceof Request ? input.url : input.toString());
      return Promise.resolve(Response.json({ id: 9, login: "nibfin" }));
    };
    try {
      const client = await defaultActionDeps.connect("t", () => {});
      assert.deepEqual(client.actor, { id: 9, login: "nibfin" });
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(fetches, ["https://api.github.com/user"]);
  });
});
