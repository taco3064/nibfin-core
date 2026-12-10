import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError } from "./errors.ts";
import * as config from "./index.ts";
import { configFileName } from "./file-name.ts";
import { toolNames } from "./schema.ts";
import { defaultToolExecutables } from "./tools.ts";

test("the config module exports its public API", () => {
  assert.deepEqual(Object.keys(config).toSorted(), [
    "prepareTools",
    "readNibfinConfig",
    "resolveRoleSkill",
  ]);
  assert.equal(configFileName, ".nibfin/settings.json");
  assert.deepEqual(toolNames, ["node", "python", "go"]);
  assert.deepEqual(defaultToolExecutables, {
    tar: { command: "tar", args: [] },
    uv: { command: "uv", args: [] },
  });
});

test("ConfigError keeps its code and cause", () => {
  const cause = new Error("inner");
  const error = new ConfigError("CONFIG_INVALID", "msg", cause);
  assert.equal(error.name, "ConfigError");
  assert.equal(error.code, "CONFIG_INVALID");
  assert.equal(error.message, "msg");
  assert.equal(error.cause, cause);
  assert.ok(error instanceof Error);
});
