import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inputName, readCommand, readRepositoryDispatchInputs } from "./inputs.ts";

function rejects(read: () => unknown, message: string) {
  assert.throws(read, (error: unknown) => {
    const { code } = error as { code?: unknown };
    assert.equal(code, "STAGE_INPUT_INVALID");
    assert.equal((error as Error).message, message);
    assert.ok(!(error as Error).message.includes("secret-token"));
    return true;
  });
}

describe("inputName", () => {
  it("upper-cases the name and keeps hyphens, as the runner does", () => {
    assert.equal(inputName("event-type"), "INPUT_EVENT-TYPE");
    assert.equal(inputName("token"), "INPUT_TOKEN");
  });
});

describe("readCommand", () => {
  it("reads repository-dispatch", () => {
    assert.equal(
      readCommand({ INPUT_COMMAND: "repository-dispatch" }),
      "repository-dispatch",
    );
  });

  it("rejects a missing or unknown command, without its value", () => {
    rejects(() => readCommand({}), "INPUT_COMMAND is missing");
    for (const command of ["deploy", "wake", "job-failed", "secret-token"]) {
      rejects(
        () => readCommand({ INPUT_COMMAND: command }),
        "INPUT_COMMAND must be one of repository-dispatch",
      );
    }
  });
});

describe("readRepositoryDispatchInputs", () => {
  const dispatchEnv = {
    INPUT_COMMAND: "repository-dispatch",
    INPUT_TOKEN: "secret-token",
    INPUT_REPOSITORY: "acme/e2e",
    "INPUT_EVENT-TYPE": "issue-delivered",
    INPUT_PAYLOAD: '{"repository": "acme/app", "issue": 7}\n',
  };

  it("reads the repository, the event type, the payload and the token", () => {
    assert.deepEqual(readRepositoryDispatchInputs(dispatchEnv), {
      token: "secret-token",
      repository: { owner: "acme", repo: "e2e" },
      eventType: "issue-delivered",
      payload: { repository: "acme/app", issue: 7 },
    });
  });

  const invalid: [string, Record<string, string | undefined>, string][] = [
    [
      "a missing repository",
      { INPUT_REPOSITORY: undefined },
      "INPUT_REPOSITORY is missing",
    ],
    [
      "a bad repository",
      { INPUT_REPOSITORY: "e2e" },
      "INPUT_REPOSITORY must be <owner>/<repo>",
    ],
    ["a missing event type", { "INPUT_EVENT-TYPE": " " }, "INPUT_EVENT-TYPE is missing"],
    ["a missing payload", { INPUT_PAYLOAD: "" }, "INPUT_PAYLOAD is missing"],
    ["a payload that is not JSON", { INPUT_PAYLOAD: "{" }, "must be a JSON object"],
    ["a JSON array payload", { INPUT_PAYLOAD: "[7]" }, "must be a JSON object"],
    ["a null payload", { INPUT_PAYLOAD: "null" }, "must be a JSON object"],
    ["a missing token", { INPUT_TOKEN: undefined }, "INPUT_TOKEN is missing"],
  ];
  for (const [name, overrides, message] of invalid) {
    it(`rejects ${name}`, () => {
      const full = message.startsWith("INPUT_") ? message : `INPUT_PAYLOAD ${message}`;
      rejects(() => readRepositoryDispatchInputs({ ...dispatchEnv, ...overrides }), full);
    });
  }
});
