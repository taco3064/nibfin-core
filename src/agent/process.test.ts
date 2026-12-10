import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runStreaming } from "./process.ts";

describe("runStreaming with a signal", () => {
  const sink = { write: () => true };
  const sleeping = (signal: AbortSignal, onLine: () => void = () => {}) =>
    runStreaming({
      command: { command: process.execPath, args: ["-e"] },
      args: ["console.log('up'); setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
      env: {},
      stdin: "",
      stdout: sink,
      stderr: sink,
      onLine,
      signal,
    });

  it("kills the process when it aborts, or when it already has", async () => {
    const later = new AbortController();
    const status = await sleeping(later.signal, () => later.abort());
    assert.equal(status.signal, "SIGKILL");
    assert.equal((await sleeping(AbortSignal.abort())).signal, "SIGKILL");
  });
});
