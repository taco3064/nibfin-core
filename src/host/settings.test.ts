import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { HostError } from "./errors.ts";
import { digestImage, settingsJson } from "./fixtures.test.ts";
import {
  defaultLimits,
  hostDir,
  parseSettings,
  readHostKey,
  readSettings,
} from "./settings.ts";

function refused(json: unknown, field: string) {
  assert.throws(
    () => parseSettings("/h", typeof json === "string" ? json : JSON.stringify(json)),
    (error: unknown) =>
      error instanceof HostError && error.code === "HOST_SETTINGS_INVALID" &&
      error.message.includes(field),
  );
}

describe("parseSettings", () => {
  it("keeps the provider order and fills in the default limits", () => {
    const settings = parseSettings("/h", JSON.stringify(settingsJson));
    assert.deepEqual(settings, {
      dir: "/h",
      connections: [{ worker: "https://nibfin.example.workers.dev", user: 42 }],
      user: 42,
      name: "desk",
      image: digestImage,
      providers: [
        { name: "codex", slots: 1 },
        { name: "claude", slots: 2, model: "claude-opus-5-5" },
        { name: "scripted", slots: 0 },
      ],
      limits: defaultLimits,
      verificationSlots: 1,
    });
  });

  it("takes a count of verification slots, none included", () => {
    for (const verificationSlots of [0, 3, 64]) {
      const json = JSON.stringify({ ...settingsJson, verificationSlots });
      assert.equal(parseSettings("/h", json).verificationSlots, verificationSlots);
    }
  });

  it("takes partial limits and a tagged image", () => {
    const settings = parseSettings("/h", JSON.stringify({
      ...settingsJson,
      worker: "https://w.example/",
      image: "ghcr.io/taco3064/nibfin:main",
      limits: { enabled: false, memory: "4g" },
    }));
    assert.equal(settings.connections[0].worker, "https://w.example");
    assert.equal(settings.image, "ghcr.io/taco3064/nibfin:main");
    assert.deepEqual(settings.limits, { ...defaultLimits, enabled: false, memory: "4g" });
    const full = parseSettings("/h", JSON.stringify({
      ...settingsJson,
      limits: { enabled: true, memory: "2g", memoryHigh: "1g", pids: 10, cpus: "1.5" },
    }));
    assert.deepEqual(full.limits, {
      enabled: true, memory: "2g", memoryHigh: "1g", pids: 10, cpus: "1.5",
    });
  });

  it("takes an optional instance name", () => {
    for (const instance of ["e2e", "A", "9.b_c-d", "x".repeat(64)]) {
      const json = JSON.stringify({ ...settingsJson, instance });
      assert.equal(parseSettings("/h", json).instance, instance);
    }
  });

  it("refuses a malformed instance name without repeating it", () => {
    const malformed = [
      "", null, 7, ".secret", "_secret", "-secret", "sec ret", "sec=ret", "sec,ret",
      "sec*ret", "secret\n", "sec\nret", "s".repeat(65),
    ];
    for (const instance of malformed) {
      assert.throws(
        () => parseSettings("/h", JSON.stringify({ ...settingsJson, instance })),
        (error: unknown) =>
          error instanceof HostError && error.code === "HOST_SETTINGS_INVALID" &&
          error.message === "settings.json: instance is missing or malformed; " +
            "fix it with gh nibfin and restart nibfin-host",
        JSON.stringify(instance),
      );
    }
  });

  it("names the malformed field, never its value", () => {
    refused("{", "is not JSON");
    refused([], "not a JSON object");
    refused({ ...settingsJson, user: 0 }, "user");
    refused({ ...settingsJson, worker: "http://w.example" }, "worker");
    refused({ ...settingsJson, worker: "https://" }, "not an https URL");
    refused({ ...settingsJson, worker: "https://u:p@w.example" }, "origin only");
    refused({ ...settingsJson, worker: "https://w.example/x" }, "origin only");
    refused({ ...settingsJson, worker: "https://w.example/?a" }, "origin only");
    refused({ ...settingsJson, worker: "https://w.example/#a" }, "origin only");
    refused({ ...settingsJson, name: "" }, "name");
    refused({ ...settingsJson, image: "-x" }, "image");
    refused({ ...settingsJson, providers: [] }, "providers is not an object");
    refused({ ...settingsJson, providers: { gemini: { slots: 1 } } }, "providers");
    refused({ ...settingsJson, providers: { claude: 2 } }, "providers.claude is not");
    refused({ ...settingsJson, providers: { claude: { slots: 65 } } }, ".slots");
    refused({ ...settingsJson, providers: { claude: { slots: -1 } } }, ".slots");
    refused({ ...settingsJson, providers: { claude: { slots: 1.5 } } }, ".slots");
    refused(
      { ...settingsJson, providers: { claude: { slots: 1, model: "a b" } } },
      "providers.claude.model",
    );
    refused({ ...settingsJson, limits: [] }, "limits is not an object");
    refused({ ...settingsJson, limits: { enabled: "no" } }, "limits.enabled");
    refused({ ...settingsJson, limits: { pids: 0 } }, "limits.pids");
    refused({ ...settingsJson, limits: { memory: "3 g" } }, "limits.memory");
    refused({ ...settingsJson, limits: { memoryHigh: 1 } }, "limits.memoryHigh");
    refused({ ...settingsJson, limits: { cpus: "x" } }, "limits.cpus");
    for (const verificationSlots of [-1, 65, 1.5, "1", null]) {
      refused({ ...settingsJson, verificationSlots }, "verificationSlots");
    }
  });
});

describe("the host directory", () => {
  it("must be an absolute NIBFIN_HOST_DIR", () => {
    assert.equal(hostDir({ NIBFIN_HOST_DIR: "/srv/h" }), "/srv/h");
    assert.throws(() => hostDir({}), /HOST|absolute/);
    assert.throws(() => hostDir({ NIBFIN_HOST_DIR: "h" }), /absolute/);
  });

  it("reads settings.json and the host key", async () => {
    const dir = await makeTempDir("host-settings-");
    await assert.rejects(readSettings(dir), (error: HostError) =>
      error.code === "HOST_SETTINGS_INVALID" && /cannot be read/.test(error.message));
    await assert.rejects(readHostKey(dir), (error: HostError) =>
      error.code === "HOST_KEY_INVALID");
    await writeFile(join(dir, "settings.json"), JSON.stringify(settingsJson));
    await writeFile(join(dir, "host-key"), "key-123\n", { mode: 0o600 });
    assert.equal((await readSettings(dir)).user, 42);
    assert.equal(await readHostKey(dir), "key-123");
    await writeFile(join(dir, "host-key"), "two words");
    await assert.rejects(readHostKey(dir), /HOST|malformed/);
  });
});
