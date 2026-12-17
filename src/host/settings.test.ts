import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { HostError } from "./errors.ts";
import { digestImage, settingsJson } from "./fixtures.test.ts";
import {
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

describe("parseSettings with connections", () => {
  const acme =
    { id: "acme", worker: "https://acme.example/", installation: 5, user: 7 };
  const parse = (extra: object) =>
    parseSettings("/h", JSON.stringify({ ...settingsJson, ...extra }));
  const own =
    { worker: "https://nibfin.example.workers.dev", installation: 123, user: 42 };
  const named = {
    id: "acme", kind: "hosting", worker: "https://acme.example", installation: 5,
    user: 7,
  };

  it("puts the default connection first, and does without one", () => {
    const beta = {
      id: "beta",
      worker: "https://beta.example",
      installation: 5,
      user: 8,
      slotLimit: 64,
    };
    assert.deepEqual(parse({ slotLimit: 1, connections: [acme, beta] }).connections,
      [{ ...own, slotLimit: 1 }, named, { ...beta, kind: "hosting" }]);
    assert.deepEqual(parse({ worker: undefined, connections: [acme] }).connections,
      [named]);
    assert.deepEqual(parse({ connections: [] }).connections, [own]);
  });

  it("takes several installations of one Worker", () => {
    const other = { ...named, worker: own.worker };
    const second = { ...other, id: "beta", installation: 6 };
    assert.deepEqual(parse({ connections: [other, second] }).connections,
      [own, other, second]);
  });

  it("reads each named connection's kind, hosting when it has none", () => {
    const org = { ...acme, id: "org", kind: "own", installation: 6, user: 42 };
    const hosting = { ...acme, kind: "hosting" };
    assert.deepEqual(parse({ connections: [hosting, org] }).connections,
      [own, named, { ...org, worker: named.worker }]);
    for (const kind of ["Own", "", null, true]) {
      refused({ ...settingsJson, connections: [{ ...acme, kind }] },
        "connections[0].kind");
    }
    // Only the station's own user may have an own connection.
    refused({ ...settingsJson, connections: [{ ...acme, kind: "own" }] },
      "connections[0].user");
  });

  it("needs an installation of every connection", () => {
    for (const installation of [undefined, 0, 1.5, "5"]) {
      refused({ ...settingsJson, installation }, "installation");
      refused({ ...settingsJson, connections: [{ ...acme, installation }] },
        "connections[0].installation");
    }
  });

  it("names a malformed field", () => {
    const beta = { ...acme, id: "beta", worker: "https://beta.example" };
    for (const [extra, field] of [
      [{ connections: null }, "connections"],
      [{ connections: {} }, "connections"],
      [{ connections: [1] }, "connections[0]"],
      [{ connections: [{ ...acme, id: "a/b" }] }, "connections[0].id"],
      [{ connections: [{ ...acme, worker: "http://a" }] }, "connections[0].worker"],
      [{ connections: [{ ...acme, user: 0 }] }, "connections[0].user"],
      [{ connections: [{ ...acme, slotLimit: 0 }] }, "connections[0].slotLimit"],
      [{ connections: [{ ...acme, slotLimit: 65 }] }, "connections[0].slotLimit"],
      [{ slotLimit: 1.5 }, "slotLimit"],
      [{ connections: [acme, { ...beta, id: "ACME" }] }, "uses an id twice"],
      [{ connections: [acme, { ...beta, worker: acme.worker }] },
        "a Worker and installation twice"],
      [{ connections: [{ ...acme, worker: own.worker, installation: 123 }] },
        "a Worker and installation twice"],
      [{ worker: undefined, connections: [] }, "worker"],
    ] as const) {
      refused({ ...settingsJson, ...extra }, field);
    }
  });

  it("reads a named connection's key from its own file", async () => {
    const dir = await makeTempDir("host-keys-");
    await assert.rejects(readHostKey(dir, "acme"), /host-keys\/acme is missing/);
    await mkdir(join(dir, "host-keys"));
    await writeFile(join(dir, "host-keys", "acme"), "key-acme\n");
    assert.equal(await readHostKey(dir, "acme"), "key-acme");
  });
});

describe("parseSettings", () => {
  it("keeps the provider order and fills in the default limits", () => {
    const settings = parseSettings("/h", JSON.stringify(settingsJson));
    assert.deepEqual(settings, {
      dir: "/h",
      connections: [
        { worker: "https://nibfin.example.workers.dev", installation: 123, user: 42 },
      ],
      user: 42,
      name: "desk",
      image: digestImage,
      slots: 3,
      providers: [
        { name: "scripted" },
        { name: "claude", model: "claude-opus-5-5" },
      ],
      containerLimits: true,
      jobMemory: "3g",
      verificationSlots: 1,
    });
  });

  it("takes a count of verification slots, none included", () => {
    for (const verificationSlots of [0, 3, 64]) {
      const json = JSON.stringify({ ...settingsJson, verificationSlots });
      assert.equal(parseSettings("/h", json).verificationSlots, verificationSlots);
    }
  });

  it("reads the old form's limits and a tagged image", () => {
    const parse = (limits: unknown) =>
      parseSettings("/h", JSON.stringify({
        ...settingsJson,
        worker: "https://w.example/",
        image: "ghcr.io/taco3064/nibfin:main",
        limits,
        cgroupSlice: "nibfin.slice",
        jobMemory: "9g",
      }));
    const off = parse({ enabled: false });
    assert.equal(off.connections[0].worker, "https://w.example");
    assert.equal(off.image, "ghcr.io/taco3064/nibfin:main");
    assert.deepEqual(
      [off.containerLimits, off.jobMemory, off.cgroup], [false, "3g", undefined]);
    assert.equal(parse({ enabled: true }).jobMemory, "3g");
    const full = parse(
      { enabled: true, memory: "2g", memoryHigh: "1g", pids: 10, cpus: "1.5" });
    assert.deepEqual([full.containerLimits, full.jobMemory], [true, "2g"]);
  });

  it("sums the old form's slots, at most 64, leaving out empty providers", () => {
    const parse = (providers: object) =>
      parseSettings("/h", JSON.stringify({ ...settingsJson, providers }));
    const many = parse({ claude: { slots: 64 }, scripted: { slots: 64 } });
    assert.equal(many.slots, 64);
    refused({ ...settingsJson, providers: { claude: {} } }, ".slots");
    const none = parse({ claude: { slots: 0 } });
    assert.deepEqual([none.slots, none.providers], [0, []]);
  });

  const path = "/user.slice/user-1000.slice/user@1000.service/nibfin.slice";
  const shared = {
    ...settingsJson,
    slots: 4,
    providers: { claude: { slots: 4, model: "m" }, scripted: {} },
    limits: "ignored",
  };

  it("reads the new form with one count, with or without a slice", () => {
    const parse = (extra: object) =>
      parseSettings("/h", JSON.stringify({ ...shared, ...extra }));
    const plain = parse({});
    assert.deepEqual(plain.providers,
      [{ name: "claude", model: "m" }, { name: "scripted" }]);
    assert.deepEqual(
      [plain.slots, plain.containerLimits, plain.jobMemory, plain.cgroup],
      [4, true, "2g", undefined]);
    const full = parse({
      cgroupSlice: "nibfin.slice", cgroupPath: path, containerLimits: false,
      jobMemory: "512m",
    });
    assert.deepEqual(full.cgroup, { slice: "nibfin.slice", path });
    assert.deepEqual([full.containerLimits, full.jobMemory], [false, "512m"]);
  });

  it("skips a leftover codex entry unread, in either form (R5.107)", () => {
    const parse = (extra: object) =>
      parseSettings("/h", JSON.stringify({ ...settingsJson, ...extra }));
    const old = parse({ providers: { codex: { slots: 5 }, claude: { slots: 2 } } });
    assert.deepEqual(
      [old.slots, old.providers, old.skippedCodex], [2, [{ name: "claude" }], true]);
    const both = parse({ ...shared, providers: { codex: {}, claude: { model: "m" } } });
    assert.deepEqual(
      [both.slots, both.providers, both.skippedCodex],
      [4, [{ name: "claude", model: "m" }], true]);
    const malformed = parse({ ...shared, providers: { codex: 7, claude: {} } });
    assert.deepEqual([malformed.slots, malformed.skippedCodex], [4, true]);
    const alone = parse({ ...shared, providers: { codex: {} } });
    assert.deepEqual(
      [alone.slots, alone.providers, alone.skippedCodex], [0, [], true]);
    const oldAlone = parse({ providers: { codex: { slots: 3 } } });
    assert.deepEqual(
      [oldAlone.slots, oldAlone.providers, oldAlone.skippedCodex], [0, [], true]);
    assert.equal(parse({}).skippedCodex, undefined);
    refused({ ...shared, providers: { codex: {}, gemini: {} } }, "providers");
    refused({ ...shared, slots: 0, providers: { codex: {} } }, "slots");
    refused({ ...shared, providers: {} }, "names no provider");
  });

  it("refuses a malformed field of the new form", () => {
    const slice = { cgroupSlice: "nibfin.slice", cgroupPath: path };
    for (const [extra, field] of [
      [{ slots: 0 }, "slots"],
      [{ slots: 65 }, "slots"],
      [{ slots: "2" }, "slots"],
      [{ providers: {} }, "providers"],
      [{ providers: { claude: { slots: 65 } } }, ".slots"],
      [{ containerLimits: "no" }, "containerLimits"],
      [{ jobMemory: "2 g" }, "jobMemory"],
      [{ cgroupSlice: "nibfin.slice" }, "cgroupPath"],
      [{ cgroupPath: path }, "cgroupSlice"],
      [{ ...slice, cgroupSlice: "nibfin" }, "cgroupSlice"],
      [{ ...slice, cgroupSlice: "other.slice" }, "cgroupPath"],
      [{ ...slice, cgroupPath: "nibfin.slice" }, "cgroupPath"],
      [{ ...slice, cgroupPath: "/a/../nibfin.slice" }, "cgroupPath"],
    ] as const) {
      refused({ ...shared, ...extra }, field);
    }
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
