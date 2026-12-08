import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { capture } from "../cli/fake-io.test.ts";
import { realPodman } from "./pull-image.ts";
import { realWait } from "../github/retry.ts";
import { runGitProcess } from "../stages/git.ts";
import { reportJobFailed } from "../stages/pending.ts";
import { defaultHostCliDeps, type HostCliDeps, hostUsage, runHost } from "./cli.ts";
import {
  fakeFetch,
  fakePodman,
  jobId,
  manualTimers,
  settingsJson,
} from "./fixtures.test.ts";
import { openJobSocket } from "./job-socket.ts";
import { type ConnectionEvents, dialWebSocket, realAfter } from "./link.ts";

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => err.push(text) },
    },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

async function hostDirWith(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir("host-cli-");
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  return dir;
}

function deps(dir: string, extra: Partial<HostCliDeps> = {}): HostCliDeps {
  return {
    ...defaultHostCliDeps,
    env: { NIBFIN_HOST_DIR: dir, PATH: "/bin" },
    onSignal: () => assert.fail("no signal expected"),
    exit: () => assert.fail("no exit expected"),
    ...extra,
  };
}

describe("nibfin host", () => {
  it("prints its usage", async () => {
    const h = io();
    assert.equal(await runHost(["--help"], h.io, deps("/x")), 0);
    assert.equal(h.out(), hostUsage);
    const bad = io();
    assert.equal(await runHost(["status", "--all"], bad.io, deps("/x")), 1);
    assert.equal(bad.err(), hostUsage);
    assert.equal(await runHost([], bad.io, deps("/x")), 1);
  });

  it("is reached through nibfin host", async () => {
    const result = await capture(["host", "--help"]);
    assert.deepEqual(result, { code: 0, stdout: hostUsage, stderr: "" });
  });

  it("prints a job's log by its id", async () => {
    const dir = await hostDirWith({ [`logs/${jobId}.log`]: "step one\n" });
    const h = io();
    assert.equal(await runHost(["log", jobId], h.io, deps(dir)), 0);
    assert.equal(h.out(), "step one\n");
    const bad = io();
    assert.equal(await runHost(["log", "../settings"], bad.io, deps(dir)), 1);
    assert.equal(bad.err(), "nibfin: JOB_INVALID: The job id must be a UUID\n");
    const missing = io();
    const other = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    assert.equal(await runHost(["log", other], missing.io, deps(dir)), 1);
    assert.match(missing.err(), /^nibfin: HOST_LOG_MISSING: No log for job/);
  });

  it("prints the status, and follows it until stopped", async () => {
    const dir = await hostDirWith({ "status.json": '{"a":1}\n' });
    const h = io();
    assert.equal(await runHost(["status"], h.io, deps(dir)), 0);
    assert.equal(h.out(), '{"a":1}\n');
    const empty = await hostDirWith({});
    const missing = io();
    assert.equal(await runHost(["status"], missing.io, deps(empty)), 1);
    assert.match(missing.err(), /ENOENT/);

    const controller = new AbortController();
    const follow = io();
    const following = runHost(["status", "--follow"], follow.io,
      deps(empty, { signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await writeFile(join(empty, "other.txt"), "x");
    await writeFile(join(empty, "status.json"), '{"b":2}\n');
    for (let i = 0; i < 100 && follow.out() === ""; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    controller.abort();
    assert.equal(await following, 0);
    assert.match(follow.out(), /^\{"b":2\}\n/);
  });

  it("reports a watch that fails", async () => {
    const h = io();
    const dir = join(await hostDirWith({}), "missing");
    assert.equal(await runHost(["status", "--follow"], h.io, deps(dir)), 1);
    assert.match(h.err(), /ENOENT/);
  });

  it("refuses to run without valid settings", async () => {
    const h = io();
    assert.equal(await runHost(["run"], h.io, deps(await hostDirWith({}))), 1);
    assert.match(h.err(), /HOST_SETTINGS_INVALID/);
  });
});

describe("nibfin host run", () => {
  it("connects, runs jobs, keeps status.json and stops on a signal", async () => {
    const dir = await hostDirWith({
      "settings.json": JSON.stringify(settingsJson),
      "host-key": "key-1\n",
    });
    const timers = manualTimers();
    let events: ConnectionEvents | undefined;
    const sent: string[] = [];
    let stop: (() => void) | undefined;
    const exits: number[] = [];
    const refused = () => Response.json({ code: "HOST_KEY_INVALID" }, { status: 401 });
    const fetch = fakeFetch(
      Response.json({ state: "done" }),
      refused(), refused(), refused(), refused(),
    );
    const podman = fakePodman((args) =>
      args[0] === "ps"
        ? { exitCode: 125, stderr: "no service\n" }
        : { exitCode: args[1] === "exists" ? 1 : 0 });
    const h = io();
    const running = runHost(["run"], h.io, deps(dir, {
      fetch: fetch.fetch,
      dial: (url, key, connectionEvents) => {
        assert.equal(url, "wss://nibfin.example.workers.dev/hosts/connect");
        assert.equal(key, "key-1");
        events = connectionEvents;
        return { send: (text) => sent.push(text), ping: () => {}, terminate: () => {} };
      },
      after: timers.after,
      podman: podman.run,
      wait: () => Promise.resolve(),
      now: () => Date.parse("2026-11-30T12:00:00Z"),
      onSignal: (resolve) => {
        stop = resolve;
      },
      exit: (code) => exits.push(code),
    }));
    for (let i = 0; i < 100 && events === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const status = async () =>
      JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as {
        worker: { state: string };
        slots: unknown;
        jobs: unknown[];
      };
    assert.equal((await status()).worker.state, "connecting");
    events!.open();
    assert.deepEqual(sent, [
      '{"type":"hello","slots":{"codex":1,"claude":2},"verification":1,"alive":true}',
    ]);
    assert.equal((await status()).worker.state, "connected");
    assert.deepEqual((await status()).slots, {
      codex: { total: 1, busy: 0 },
      claude: { total: 2, busy: 0 },
      scripted: { total: 0, busy: 0 },
    });
    // An invalid job is acked; a job whose token the Worker refuses stops the link.
    events!.message(JSON.stringify({ type: "job", id: jobId, stage: "x" }));
    events!.message(JSON.stringify({
      type: "job", id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", repo: "o/r", issue: 1,
      stage: "route", writers: [], unconditional: true,
    }));
    for (let i = 0; i < 200 && (await status()).worker.state !== "key-refused"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal((await status()).worker.state, "key-refused");
    assert.equal(fetch.requests[0].url,
      `https://nibfin.example.workers.dev/jobs/${jobId}/done`);
    stop!();
    assert.equal(await running, 0);
    assert.deepEqual(exits, [0]);
    const out = h.out();
    assert.match(out, /nibfin-host desk for user 42 starting/);
    assert.match(out, /Could not list exited job containers: HOST_PODMAN_FAILED/);
    assert.match(out, /HOST_KEY_INVALID/);
    assert.match(out, /Stopped; running job containers keep running/);
    assert.doesNotMatch(out, /key-1/);
  });
});

describe("nibfin host run told to stop a job", () => {
  it("removes the job's container and acks the stop", async () => {
    const dir = await hostDirWith({
      "settings.json": JSON.stringify(settingsJson),
      "host-key": "key-1\n",
    });
    const fetch = fakeFetch(Response.json({ state: "done" }));
    const podman = fakePodman(() => ({ exitCode: 0, stdout: "[]" }));
    let events: ConnectionEvents | undefined;
    let stop: (() => void) | undefined;
    const running = runHost(["run"], io().io, deps(dir, {
      fetch: fetch.fetch,
      podman: podman.run,
      after: manualTimers().after,
      dial: (_url, _key, connectionEvents) => {
        events = connectionEvents;
        return { send: () => {}, ping: () => {}, terminate: () => {} };
      },
      onSignal: (resolve) => {
        stop = resolve;
      },
      exit: () => undefined,
    }));
    for (let i = 0; i < 100 && events === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    events!.message(JSON.stringify({ type: "stop", id: jobId }));
    for (let i = 0; i < 100 && fetch.requests.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    stop!();
    assert.equal(await running, 0);
    assert.deepEqual(podman.calls.at(-1)!.args,
      ["rm", "--force", "--ignore", `nibfin-job-${jobId}`]);
    assert.equal(fetch.requests[0].init.body, '{"result":"JOB_STOPPED"}');
  });
});

describe("nibfin host run with nothing to sweep", () => {
  it("starts the link after the sweep", async () => {
    const dir = await hostDirWith({
      "settings.json": JSON.stringify(settingsJson),
      "host-key": "key-1\n",
    });
    const podman = fakePodman(() => ({ exitCode: 0, stdout: "[]" }));
    let dialled = 0;
    const h = io();
    const code = await runHost(["run"], h.io, deps(dir, {
      podman: podman.run,
      dial: () => {
        dialled += 1;
        return { send: () => {}, ping: () => {}, terminate: () => {} };
      },
      onSignal: (stop) => stop(),
      exit: () => undefined,
    }));
    assert.equal(code, 0);
    assert.equal(dialled, 1);
    assert.doesNotMatch(h.out(), /Could not list/);
  });
});

describe("defaultHostCliDeps", () => {
  it("uses the real clients, processes and timers", async () => {
    const d = defaultHostCliDeps;
    assert.equal(d.env, process.env);
    assert.equal(d.dial, dialWebSocket);
    assert.equal(d.after, realAfter);
    assert.equal(d.podman, realPodman);
    assert.equal(d.git, runGitProcess);
    assert.equal(d.report, reportJobFailed);
    assert.equal(d.openSocket, openJobSocket);
    assert.equal(d.wait, realWait);
    assert.ok(Math.abs(d.now() - Date.now()) < 1000);
    assert.equal(await (await d.fetch("data:,hi")).text(), "hi");
  });

  it("connects as the App bot", async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (input) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return Promise.resolve(Response.json({ id: 99, login: "nibfin-octo[bot]" }));
    };
    try {
      const stop = new AbortController();
      const client = await defaultHostCliDeps.connect(
        "t", "nibfin-octo[bot]", () => {}, stop.signal,
      );
      assert.deepEqual(client.actor, { id: 99, login: "nibfin-octo[bot]" });
      // Once the job is stopped, the client's requests fail.
      globalThis.fetch = (_input, init) => {
        assert.equal(init?.signal?.aborted, true);
        return Promise.reject(init.signal.reason as Error);
      };
      stop.abort();
      await assert.rejects(client.request("POST /repos/o/r/issues/1/comments"));
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(urls, ["https://api.github.com/users/nibfin-octo%5Bbot%5D"]);
  });

  it("stops on SIGTERM or SIGINT and exits the process", () => {
    const stop = () => undefined;
    defaultHostCliDeps.onSignal(stop);
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      assert.ok(process.listeners(signal).includes(stop));
      process.removeListener(signal, stop);
    }
    const codes: unknown[] = [];
    const exit = Object.getOwnPropertyDescriptor(process, "exit")!;
    Object.defineProperty(process, "exit", {
      ...exit,
      value: (code: number) => codes.push(code),
    });
    try {
      defaultHostCliDeps.exit(3);
    } finally {
      Object.defineProperty(process, "exit", exit);
    }
    assert.deepEqual(codes, [3]);
  });
});
