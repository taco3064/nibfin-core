// The image build's time limit and retries, .github/scripts/retry-step.sh, run with
// stand-in commands and a fake `sleep` for the waits between attempts. Nothing here
// downloads anything.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

// Relative to the repository root, which each run uses as its directory.
const script = ".github/scripts/retry-step.sh";

let root: string;

beforeEach(() => {
  const base = resolve(import.meta.dirname, "../../.test-tmp");
  mkdirSync(base, { recursive: true });
  root = mkdtempSync(join(base, "retry-"));
  const sleep = join(root, "sleep");
  writeFileSync(sleep, `#!/bin/sh\necho "$1" >> "${root}/waits.log"\n`);
  chmodSync(sleep, 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const log = (name: string) => {
  const path = join(root, `${name}.log`);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
};

/** Runs the step "fetch things", whose command is the shell text `command`. */
const step = (command: string, limit = 60) =>
  // No resolved path may enter the argument list, since CodeQL reads all of it as
  // shell text; the attempts log's path goes through the environment instead.
  spawnSync(
    "/bin/sh",
    [script, String(limit), "fetch things", "sh", "-c",
      `echo "$ATTEMPT" >> "$ATTEMPTS_LOG"\n${command}`],
    {
      encoding: "utf8",
      cwd: resolve(import.meta.dirname, "../.."),
      env: {
        PATH: `${root}:${process.env.PATH}`,
        ATTEMPTS_LOG: join(root, "attempts.log"),
      },
      // A process that outlived its attempt would hold the output open until here.
      timeout: 30_000,
    },
  );

describe("retry-step.sh", () => {
  it("runs a command that succeeds once, with its output unchanged", () => {
    const result = step("echo out; echo err >&2");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "out\n");
    assert.equal(result.stderr, "err\n");
    assert.deepEqual([log("attempts"), log("waits")], [["1"], []]);
  });

  it("goes on when a later attempt succeeds", () => {
    const result = step(`test "$ATTEMPT" -eq 3`);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([log("attempts"), log("waits")], [["1", "2", "3"], ["1", "2"]]);
    assert.equal(result.stderr,
      "fetch things: attempt 1 of 4 exited with code 1; trying again in 1 s\n" +
      "fetch things: attempt 2 of 4 exited with code 1; trying again in 2 s\n");
  });

  it("fails with the last exit code after 4 attempts", () => {
    const result = step(`exit $((ATTEMPT + 10))`);
    assert.equal(result.status, 1);
    assert.deepEqual(log("attempts"), ["1", "2", "3", "4"]);
    assert.deepEqual(log("waits"), ["1", "2", "4"]);
    assert.ok(result.stderr.endsWith(
      "\nfetch things failed after 4 attempts: the last attempt exited with code 14\n",
    ), result.stderr);
  });

  it("ends stalled attempts, children that ignore TERM included", () => {
    // The stand-in and its background child both block on the real sleep.
    const result = step(`trap '' TERM HUP\n/bin/sleep 60 &\n/bin/sleep 60`, 1);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.deepEqual(log("attempts"), ["1", "2", "3", "4"]);
    assert.match(result.stderr, /attempt 1 of 4 timed out after 1 s; trying again/);
    assert.match(result.stderr,
      /fetch things failed after 4 attempts: the last attempt timed out after 1 s\n$/);
  });

  it("reports a KILL before the limit as an exit code, not a timeout", () => {
    const result = step("kill -KILL $$");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /the last attempt exited with code 137\n$/);
    assert.doesNotMatch(result.stderr, /timed out/);
  });
});
