import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { parseSettings } from "./settings.ts";
import { settingsJson } from "./fixtures.test.ts";
import { buildStatus, statusPath, writeStatus } from "./status.ts";

describe("the status feed", () => {
  it("counts agent jobs as busy, in total and by provider", async () => {
    const dir = await makeTempDir("host-status-");
    const settings = parseSettings(dir, JSON.stringify(settingsJson));
    const job = (stage: string, provider?: string) => ({
      id: stage, repo: "o/r", issue: 1, stage, provider, state: "running" as const,
      startedAt: "t", log: "l",
    });
    const status = buildStatus(
      settings,
      { state: "connected", since: "s" },
      [job("deliver", "claude"), job("route"), job("finish", "claude"),
        job("shape", "scripted")],
      Date.parse("2026-11-30T12:00:00Z"),
    );
    assert.deepEqual(status.shared, { total: 3, busy: 2 });
    assert.deepEqual(status.providers, { scripted: { busy: 1 }, claude: { busy: 1 } });
    assert.deepEqual(status.slots, {
      scripted: { total: 3, busy: 1 },
      claude: { total: 3, busy: 1 },
    });
    assert.equal(status.updatedAt, "2026-11-30T12:00:00.000Z");
    writeStatus(statusPath(dir), status);
    const written = await readFile(statusPath(dir), "utf8");
    assert.equal(written, `${JSON.stringify(status, null, 2)}\n`);
  });

  it("writes why a held job waits", async () => {
    const dir = await makeTempDir("host-status-");
    const settings = parseSettings(dir, JSON.stringify(settingsJson));
    const held = {
      id: "j", repo: "o/r", issue: 1, stage: "route", state: "held" as const,
      code: "GITHUB_READ_FAILED", reason: "the cause; the next step", startedAt: "t",
      log: "l",
    };
    const worker = { state: "connected" as const, since: "s" };
    writeStatus(statusPath(dir), buildStatus(settings, worker, [held], 0));
    const written = JSON.parse(await readFile(statusPath(dir), "utf8")) as {
      jobs: unknown[];
    };
    assert.deepEqual(written.jobs, [held]);
  });
});
