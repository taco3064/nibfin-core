import assert from "node:assert/strict";
import { test } from "node:test";
import * as agent from "./index.ts";
import { defaultExecutables } from "./run.ts";

test("the agent module exports its public API", () => {
  assert.deepEqual(Object.keys(agent).toSorted(), [
    "AgentError",
    "addCounts",
    "childEnvironment",
    "jobProviders",
    "loginCommand",
    "providerSpecs",
    "providers",
    "runAgent",
    "tokenColumns",
    "usageLimitError",
  ]);
  assert.deepEqual(defaultExecutables, {
    claude: { command: "/usr/local/bin/claude", args: [] },
    rulesync: { command: "/usr/local/bin/rulesync", args: [] },
  });
});
