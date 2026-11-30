import assert from "node:assert/strict";
import { mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { JobLog, logPath, logRetentionMs, pruneLogs } from "./job-log.ts";

describe("job logs", () => {
  it("appends masked step lines and child output", async () => {
    const dir = await makeTempDir("host-log-");
    await mkdir(join(dir, "logs"));
    const path = logPath(dir, "j1");
    const log = new JobLog(path, () => Date.parse("2026-11-30T12:00:00Z"));
    log.line("one");
    log.mask("ghs_secret");
    log.line("token ghs_secret");
    log.sink.write(Buffer.from("out ghs_secret\n"));
    log.close();
    log.line("dropped");
    const again = new JobLog(path, () => 0);
    again.sink.write("more\n");
    again.close();
    assert.equal(
      await readFile(path, "utf8"),
      "[nibfin-host 2026-11-30T12:00:00.000Z] one\n" +
        "[nibfin-host 2026-11-30T12:00:00.000Z] token ***\nout ***\nmore\n",
    );
  });

  it("removes logs older than 7 days", async () => {
    const logs = await makeTempDir("host-logs-");
    const now = Date.now();
    for (const name of ["old.log", "new.log", "old.txt"]) {
      await writeFile(join(logs, name), "x");
    }
    const old = (now - logRetentionMs - 1000) / 1000;
    await utimes(join(logs, "old.log"), old, old);
    await utimes(join(logs, "old.txt"), old, old);
    await pruneLogs(logs, now);
    assert.deepEqual((await readdir(logs)).sort(), ["new.log", "old.txt"]);
  });
});
