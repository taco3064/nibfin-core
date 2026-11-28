import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExitStatus } from "../agent/process.ts";
import { captureSink, makeTempDir } from "../agent/fake-cli.test.ts";
import { StageError } from "../stages/errors.ts";
import { PodmanExit, type PodmanRequest, pullImage, realPodman } from "./pull-image.ts";

const image = `ghcr.io/taco3064/nibfin@sha256:${"b".repeat(64)}`;
const ok: ExitStatus = { exitCode: 0, signal: null };
const failed: ExitStatus = { exitCode: 125, signal: null };
const eof =
  "Error: copying system image from manifest list: " +
  "failed to decode message from stream: unexpected EOF";

/** One try of the fake podman: its output and exit, or what it rejects with. */
type Try = { stderr?: string; stdout?: string; status: ExitStatus } | { reject: unknown };

/** A promise rejected with `value`, which may be any value, not only an Error. */
async function rejectWith(value: unknown): Promise<never> {
  await Promise.resolve();
  throw value;
}

/** A fake podman runner that plays `tries` in order and records every call. */
function fakePodman(...tries: Try[]) {
  const calls: PodmanRequest[] = [];
  const podman = (request: PodmanRequest) => {
    calls.push(request);
    const next = tries.shift();
    assert.ok(next !== undefined, "podman ran more often than the test expects");
    if ("reject" in next) {
      return rejectWith(next.reject);
    }
    request.stdout.write(next.stdout ?? "");
    request.stderr.write(next.stderr ?? "");
    return Promise.resolve(next.status);
  };
  return { podman, calls };
}

function harness(...tries: Try[]) {
  const fake = fakePodman(...tries);
  const waits: number[] = [];
  const lines: string[] = [];
  const stdout = captureSink();
  const stderr = captureSink();
  const env = { PATH: "/usr/bin" };
  const deps = {
    podman: fake.podman,
    env,
    wait: (seconds: number) => {
      waits.push(seconds);
      return Promise.resolve();
    },
    log: (line: string) => lines.push(line),
    stdout,
    stderr,
  };
  return { deps, calls: fake.calls, waits, lines, stdout, stderr, env };
}

describe("pullImage", () => {
  it("pulls once and waits for nothing when the pull succeeds", async () => {
    const h = harness({ status: ok, stdout: "Writing manifest\n" });
    await pullImage(image, h.deps);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.waits, []);
    assert.deepEqual(h.lines, []);
    assert.equal(h.stdout.text(), "Writing manifest\n");
    assert.equal(h.calls[0].env, h.env);
  });

  it("retries a pull that fails once, then succeeds", async () => {
    const h = harness(
      { status: failed, stderr: `Trying to pull…\n${eof}\n` },
      { status: ok },
    );
    await pullImage(image, h.deps);
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.waits, [1]);
    assert.deepEqual(h.lines, [
      `podman pull ${image} (retry 1 of 3): exit code 125: ${eof}; waiting 1 s`,
    ]);
    // podman's own output reaches the Job log unchanged.
    assert.equal(h.stderr.text(), `Trying to pull…\n${eof}\n`);
  });

  it("fails after 3 retries with the tries and the original cause", async () => {
    const tries = [1, 2, 3, 4].map((n) => ({
      status: failed,
      stderr: `try ${n}\n${eof}\n\n`,
    }));
    const h = harness(...tries);
    const error = await pullImage(image, h.deps).then(
      () => assert.fail("the pull should fail"),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_IMAGE_PULL_FAILED");
    assert.equal(
      error.message,
      `podman pull ${image} failed after 4 tries (3 retries): exit code 125: ${eof}`,
    );
    assert.ok(error.cause instanceof PodmanExit);
    assert.deepEqual(error.cause.status, failed);
    assert.equal(error.cause.stderr, `try 4\n${eof}\n\n`);
    assert.equal(h.calls.length, 4);
    assert.deepEqual(h.waits, [1, 4, 9]);
    assert.deepEqual(
      h.lines,
      [1, 2, 3].map(
        (k) =>
          `podman pull ${image} (retry ${k} of 3): exit code 125: ${eof}; ` +
          `waiting ${k * k} s`,
      ),
    );
    for (const n of [1, 2, 3, 4]) {
      assert.ok(h.stderr.text().includes(`try ${n}\n`));
    }
  });

  it("retries podman not starting and a signal like a failed exit", async () => {
    const missing = Object.assign(new Error("spawn podman ENOENT"), { code: "ENOENT" });
    const h = harness(
      { reject: missing },
      { status: { exitCode: null, signal: "SIGKILL" } },
      // A rejection that is not an Error is a failure too, described by its text.
      { reject: "odd" },
      { reject: missing },
    );
    const error = await pullImage(image, h.deps).then(
      () => assert.fail("the pull should fail"),
      (caught: unknown) => caught as StageError,
    );
    assert.deepEqual(h.lines, [
      `podman pull ${image} (retry 1 of 3): spawn podman ENOENT; waiting 1 s`,
      `podman pull ${image} (retry 2 of 3): signal SIGKILL; waiting 4 s`,
      `podman pull ${image} (retry 3 of 3): odd; waiting 9 s`,
    ]);
    assert.equal(error.code, "STAGE_IMAGE_PULL_FAILED");
    assert.equal(error.cause, missing);
    assert.equal(h.calls.length, 4);
  });

  it("only runs podman pull <image>, so no container starts or reruns", async () => {
    const h = harness(
      { status: failed, stderr: eof },
      { status: failed },
      { status: failed },
      { status: failed },
    );
    await assert.rejects(pullImage(image, h.deps), /failed after 4 tries/);
    assert.deepEqual(
      h.calls.map((call) => call.args),
      [1, 2, 3, 4].map(() => ["pull", image]),
    );
    // A failed exit without stderr is described by its exit alone.
    assert.match(h.lines[1], /\(retry 2 of 3\): exit code 125; waiting 4 s$/);
  });
});

describe("realPodman", () => {
  it("runs podman from PATH and forwards its output and exit", async () => {
    const dir = await makeTempDir("podman-");
    const podman = join(dir, "podman");
    await writeFile(
      podman,
      '#!/bin/sh\necho "args: $*"\necho "to stderr" >&2\nexit 3\n',
    );
    await chmod(podman, 0o755);
    const stdout = captureSink();
    const stderr = captureSink();
    const status = await realPodman({
      args: ["pull", image],
      env: { PATH: `${dir}:/usr/bin:/bin` },
      stdout,
      stderr,
    });
    assert.deepEqual(status, { exitCode: 3, signal: null });
    assert.equal(stdout.text(), `args: pull ${image}\n`);
    assert.equal(stderr.text(), "to stderr\n");
  });

  it("rejects when podman cannot be started", async () => {
    await assert.rejects(
      realPodman({
        args: ["pull", image],
        env: { PATH: "/nibfin-no-such-directory" },
        stdout: captureSink(),
        stderr: captureSink(),
      }),
      /ENOENT/,
    );
  });
});
