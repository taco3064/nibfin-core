import assert from "node:assert/strict";
import { test } from "node:test";
import * as agent from "./index.ts";
import { defaultExecutables } from "./run.ts";

test("the agent module exports its public API", () => {
  assert.deepEqual(Object.keys(agent).toSorted(), [
    "AgentError",
    "childEnvironment",
    "jobProviders",
    "loginCommand",
    "providerSpecs",
    "providers",
    "runAgent",
    "usageLimitError",
  ]);
  assert.deepEqual(defaultExecutables, {
    claude: { command: "claude", args: [] },
    codex: { command: "codex", args: [] },
    rulesync: { command: "rulesync", args: [] },
  });
});
