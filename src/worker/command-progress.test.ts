// How far an unfinished host command has come, case by case.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { commandProgress, unansweredAfterMs } from "./command-progress.ts";

const limit = unansweredAfterMs;
const reporting = { createdAt: 0, reportsStarts: true as const };
const silent = { createdAt: 0 };

const progress = (...args: Parameters<typeof commandProgress>) =>
  commandProgress(...args).progress;

describe("the progress of an unfinished command", () => {
  it("is running once picked up, however it was sent", () => {
    for (const record of [reporting, silent]) {
      assert.equal(progress({ ...record, startedAt: 1 }, [], 10 * limit), "running");
    }
  });

  it("is unknown for a station that reports no starts", () => {
    const busy = { ...reporting, startedAt: 1 };
    assert.equal(progress(silent, [busy], 10 * limit), "unknown");
  });

  it("is queued behind a running command", () => {
    const busy = { ...silent, startedAt: 1 };
    assert.equal(progress(reporting, [reporting, busy], 10 * limit), "queued");
  });

  it("is unanswered from exactly 2 minutes on", () => {
    assert.equal(limit, 120_000);
    assert.equal(progress(reporting, [reporting], limit - 1), "sent");
    assert.equal(progress(reporting, [reporting], limit), "unanswered");
    assert.match(commandProgress(reporting, [], limit).message, /within 2 minutes/);
  });

  it("counts from when the station was last free", () => {
    const waited = { ...reporting, freeSince: 5 * limit };
    assert.equal(progress(waited, [], 6 * limit - 1), "sent");
    assert.equal(progress(waited, [], 6 * limit), "unanswered");
  });

  it("is unknown beside a command whose start is never reported", () => {
    assert.equal(progress(reporting, [silent], limit - 1), "sent");
    assert.equal(progress(reporting, [silent], limit), "unknown");
  });
});
