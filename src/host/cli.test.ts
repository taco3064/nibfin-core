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
        assert.equal(url,
          "wss://nibfin.example.workers.dev/installations/123/hosts/connect");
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
      '{"type":"hello","station":{"jobs":3,"providers":["scripted","claude"]},' +
        '"slots":{"scripted":3,"claude":0},' +
        '"verification":1,"alive":true,"waiting":true,' +
        '"whole":{"jobs":3,"shared":false}}',
    ]);
    assert.equal((await status()).worker.state, "connected");
    assert.deepEqual((await status()).slots, {
      scripted: { total: 3, busy: 0 },
      claude: { total: 3, busy: 0 },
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
      `https://nibfin.example.workers.dev/installations/123/jobs/${jobId}/done`);
    stop!();
    assert.equal(await running, 0);
    assert.deepEqual(exits, [0]);
    const out = h.out();
    assert.match(out, /nibfin-host desk for user 42 starting/);
    assert.match(
      out,
      /Could not list running and exited job containers: HOST_PODMAN_FAILED/,
    );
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

describe("nibfin host run restarted over a running job container", () => {
  const label = (name: string) => `io.github.taco3064.nibfin.${name}`;
  const container = { Labels: {
    [label("job")]: jobId,
    [label("repo")]: "octo/app",
    [label("issue")]: "7",
    [label("stage")]: "deliver",
    [label("provider")]: "claude",
  } };

  for (const [name, providers] of [
    ["no providers left", { providers: {} }],
    ["no provider of the job's own", { providers: { scripted: { slots: 1 } } }],
  ] as const) {
    it(`lists the job as running in the first status.json with ${name}`, async () => {
      const dir = await hostDirWith({
        "settings.json": JSON.stringify({ ...settingsJson, ...providers }),
        "host-key": "key-1\n",
      });
      let ended: ((code: string) => void) | undefined;
      const exit = new Promise<string>((resolve) => {
        ended = resolve;
      });
      // What status.json holds when the link is first dialled: the sweep is over then.
      const first: string[] = [];
      // Whether a status.json existed while the start-up listing ran: an earlier one
      // would show no running job.
      let early: boolean | undefined;
      const podman: HostCliDeps["podman"] = async (request) => {
        if (request.args[0] === "ps") {
          early = await readFile(join(dir, "status.json"), "utf8").then(
            () => true,
            () => false,
          );
          request.stdout.write(JSON.stringify([container]));
        } else if (request.args[1] === "inspect") {
          request.stdout.write("true 0");
        } else if (request.args[0] === "wait") {
          request.stdout.write(await exit);
        }
        return { exitCode: 0, signal: null };
      };
      let stop: (() => void) | undefined;
      const fetch = fakeFetch(Response.json({ state: "done" }));
      const running = runHost(["run"], io().io, deps(dir, {
        fetch: fetch.fetch,
        podman,
        after: manualTimers().after,
        wait: () => Promise.resolve(),
        openSocket: () => Promise.resolve({ close: () => Promise.resolve() }),
        dial: () => {
          void readFile(join(dir, "status.json"), "utf8")
            .then((text) => first.push(text));
          return { send: () => {}, ping: () => {}, terminate: () => {} };
        },
        onSignal: (resolve) => {
          stop = resolve;
        },
        exit: () => undefined,
      }));
      for (let i = 0; i < 200 && first.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(early, false);
      const status = JSON.parse(first[0]) as {
        jobs: Array<{ id: string; state: string }>;
      };
      assert.deepEqual(status.jobs.map(({ id, state }) => [id, state]),
        [[jobId, "running"]]);
      ended!("0");
      for (let i = 0; i < 200 && fetch.requests.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      stop!();
      assert.equal(await running, 0);
      assert.equal(fetch.requests.length, 1);
    });
  }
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

describe("nibfin host run with a named connection", () => {
  const sha = "c".repeat(40);
  const stage = (id: string) => JSON.stringify({
    type: "job", id, repo: "o/r", stage: "verify", writers: [], unconditional: true,
    verifyStage: { stage: "test", target: sha },
  });

  it("shares the slots, redeclares them and keeps each key to its Worker", async () => {
    const dir = await hostDirWith({
      "settings.json": JSON.stringify({
        ...settingsJson,
        connections: [
          {
            id: "acme",
            worker: "https://acme.example",
            installation: 5,
            user: 7,
            slotLimit: 3,
          },
        ],
      }),
      "host-key": "key-own\n",
      "host-keys/acme": "key-acme\n",
    });
    const links = new Map<string, { events: ConnectionEvents; sent: string[] }>();
    const keys: string[] = [];
    let stop: (() => void) | undefined;
    // Every token request hangs, so each job keeps its slot.
    const fetch = (() => new Promise<Response>(() => {})) as typeof globalThis.fetch;
    const podman = fakePodman((args) =>
      args[0] === "ps"
        ? { exitCode: 0, stdout: "[]" }
        : { exitCode: 1 });
    const h = io();
    const running = runHost(["run"], h.io, deps(dir, {
      fetch,
      podman: podman.run,
      after: manualTimers().after,
      dial: (url, key, events) => {
        keys.push(`${key} ${url}`);
        const sent: string[] = [];
        links.set(key, { events, sent });
        return { send: (text) => sent.push(text), ping: () => {}, terminate: () => {} };
      },
      onSignal: (resolve) => {
        stop = resolve;
      },
      exit: () => undefined,
    }));
    for (let i = 0; i < 100 && links.size < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(keys, [
      "key-own wss://nibfin.example.workers.dev/installations/123/hosts/connect",
      "key-acme wss://acme.example/installations/5/hosts/connect",
    ]);
    const own = links.get("key-own")!;
    const acme = links.get("key-acme")!;
    own.events.open();
    acme.events.open();
    const hello = (extra: string) =>
      `{"type":"hello",${extra},"alive":true,"waiting":true`;
    const station = '"station":{"jobs":3,"providers":["scripted","claude"]},' +
      '"slots":{"scripted":3,"claude":0}';
    const whole = `"whole":{"jobs":3,"shared":true}`;
    assert.deepEqual(own.sent, [`${hello(`${station},"verification":1`)},${whole}}`]);
    assert.deepEqual(acme.sent,
      [`${hello('"slots":{},"verification":1')},"verifyOnly":true,${whole}}`]);
    own.events.message(stage(jobId));
    // The only verification slot is taken: the other Worker is told it has none.
    assert.equal(acme.sent[1],
      `${hello('"slots":{},"verification":0')},"verifyOnly":true,${whole}}`);
    assert.equal(own.sent.length, 1);
    const other = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    acme.events.message(stage(other));
    // It waits for the slot, and only its own Worker is told.
    assert.ok(acme.sent.at(-1)!.endsWith(`,"waitingJobs":["${other}"],${whole}}`));
    assert.equal(own.sent.length, 1);
    const status = JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as {
      worker: { state: string };
      connections: Array<{ id: string; slotLimit: number; worker: { state: string } }>;
      jobs: Array<{ id: string; connection?: string; state: string }>;
      verification: { total: number; busy: number };
    };
    assert.equal(status.worker.state, "connected");
    assert.deepEqual(
      status.connections.map((c) => [c.id, c.slotLimit, c.worker.state]),
      [["acme", 3, "connected"]]);
    assert.deepEqual(status.jobs.map((j) => [j.id, j.connection, j.state]),
      [[jobId, undefined, "running"], [other, "acme", "waiting"]]);
    assert.deepEqual(status.verification, { total: 1, busy: 1 });
    // A refused key stops that connection's link only.
    acme.events.close(4001, undefined, undefined);
    own.events.message(JSON.stringify({ type: "stop", id: "x" }));
    const after = JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as
      typeof status;
    assert.equal(after.worker.state, "connected");
    assert.equal(after.connections[0].worker.state, "key-refused");
    stop!();
    assert.equal(await running, 0);
    assert.match(h.out(), /\[acme\] HOST_KEY_INVALID/);
    assert.doesNotMatch(h.out(), /key-own|key-acme/);
  });

  it("gives a turn for what a Worker says waits, until its link is lost", async () => {
    const dir = await hostDirWith({
      "settings.json": JSON.stringify({
        ...settingsJson,
        connections: [
          { id: "acme", worker: "https://acme.example", installation: 5, user: 7 },
        ],
      }),
      "host-key": "key-own\n",
      "host-keys/acme": "key-acme\n",
    });
    const podman = fakePodman(() => ({ exitCode: 0, stdout: "[]" }));
    const links = new Map<string, { events: ConnectionEvents; sent: string[] }>();
    let stop: (() => void) | undefined;
    const running = runHost(["run"], io().io, deps(dir, {
      podman: podman.run,
      after: manualTimers().after,
      dial: (_url, key, events) => {
        const sent: string[] = [];
        links.set(key, { events, sent });
        return { send: (text) => sent.push(text), ping: () => {}, terminate: () => {} };
      },
      onSignal: (resolve) => {
        stop = resolve;
      },
      exit: () => undefined,
    }));
    for (let i = 0; i < 100 && links.size < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const own = links.get("key-own")!;
    const acme = links.get("key-acme")!;
    own.events.open();
    acme.events.open();
    const last = () => JSON.parse(own.sent.at(-1)!) as
      { station?: { jobs: number }; verification: number };
    // The hosting connection takes no agent job, so only its stage gets a turn.
    acme.events.message(
      JSON.stringify({ type: "waiting", agent: true, verification: true }));
    assert.deepEqual([last().station?.jobs, last().verification], [3, 0]);
    acme.events.close(1006, undefined, undefined);
    assert.deepEqual([last().station?.jobs, last().verification], [3, 1]);
    // An own connection's agent job does get a turn; it changes nothing of its own.
    const sent = own.sent.length;
    own.events.message(
      JSON.stringify({ type: "waiting", agent: true, verification: false }));
    assert.equal(own.sent.length, sent);
    stop!();
    assert.equal(await running, 0);
  });

  it("declares the slots to own connections and sweeps each to its Worker", async () => {
    const connection = (id: string, installation: number, extra: object) => ({
      id, worker: `https://${id}.example`, installation, user: 42, ...extra,
    });
    const names = ["org", "team", "acme"];
    const dir = await hostDirWith({
      "settings.json": JSON.stringify({
        ...settingsJson,
        connections: [
          connection("org", 6, { kind: "own" }),
          connection("team", 7, { kind: "own" }),
          connection("acme", 8, { user: 7 }),
        ],
      }),
      "host-key": "key-own\n",
      ...Object.fromEntries(names.map((id) => [`host-keys/${id}`, `key-${id}\n`])),
    });
    const links = new Map<string, { events: ConnectionEvents; sent: string[] }>();
    const calls: string[] = [];
    const fetch = ((url: string) => {
      calls.push(url);
      return Promise.resolve(Response.json({ state: "done" }));
    }) as typeof globalThis.fetch;
    const label = "io.github.taco3064.nibfin";
    const exited = [{ Labels: {
      [`${label}.job`]: jobId,
      [`${label}.repo`]: "octo/app",
      [`${label}.issue`]: "7",
      [`${label}.stage`]: "deliver",
      [`${label}.provider`]: "claude",
    } }];
    const podman = fakePodman((args) => {
      if (args[0] === "ps") {
        const mine = args.includes(`label=${label}.connection=42/org`);
        return { exitCode: 0, stdout: JSON.stringify(mine ? exited : []) };
      }
      if (args[0] === "container" && args.includes("--format")) {
        return { exitCode: 0, stdout: "false 0\n" };
      }
      return args[0] === "container" && args[1] === "inspect"
        ? { exitCode: 0, stdout: "[{}]" }
        : { exitCode: 0 };
    });
    let stop: (() => void) | undefined;
    const running = runHost(["run"], io().io, deps(dir, {
      fetch,
      podman: podman.run,
      after: manualTimers().after,
      dial: (_url, key, events) => {
        const sent: string[] = [];
        links.set(key, { events, sent });
        return { send: (text) => sent.push(text), ping: () => {}, terminate: () => {} };
      },
      onSignal: (resolve) => {
        stop = resolve;
      },
      exit: () => undefined,
    }));
    for (let i = 0; i < 100 && (links.size < 4 || calls.length < 1); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(calls,
      [`https://org.example/installations/6/jobs/${jobId}/done`]);
    // The swept job leaves the host before the Workers are told the slots.
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const link of links.values()) {
      link.events.open();
    }
    const whole = `"whole":{"jobs":3,"shared":true}`;
    const hello = (said: string) =>
      `{"type":"hello",${said},"verification":1,"alive":true,"waiting":true`;
    const owned = [`${hello(
      '"station":{"jobs":3,"providers":["scripted","claude"]},' +
      '"slots":{"scripted":3,"claude":0}')},${whole}}`];
    for (const key of ["key-own", "key-org", "key-team"]) {
      assert.deepEqual(links.get(key)!.sent, owned);
    }
    assert.deepEqual(links.get("key-acme")!.sent,
      [`${hello('"slots":{}')},"verifyOnly":true,${whole}}`]);
    stop!();
    assert.equal(await running, 0);
  });

  it("runs without a default connection, with or without a limit", async () => {
    const dir = await hostDirWith({
      "settings.json": JSON.stringify({
        ...settingsJson,
        worker: undefined,
        connections: [
          { id: "acme", worker: "https://acme.example", installation: 5, user: 7 },
        ],
      }),
      "host-keys/acme": "key-acme\n",
    });
    const limited = await hostDirWith({
      "settings.json": JSON.stringify({ ...settingsJson, slotLimit: 1 }),
      "host-key": "key-own\n",
    });
    const podman = fakePodman(() => ({ exitCode: 0, stdout: "[]" }));
    for (const [at, expected] of [[dir, 1], [limited, 0]] as const) {
      const sent: string[] = [];
      let open = () => {};
      const code = await runHost(["run"], io().io, deps(at, {
        podman: podman.run,
        after: manualTimers().after,
        dial: (_url, _key, events) => {
          open = () => events.open();
          return { send: (t) => sent.push(t), ping: () => {}, terminate: () => {} };
        },
        onSignal: (stop) => {
          open();
          stop();
        },
        exit: () => undefined,
      }));
      assert.equal(code, 0);
      const status = JSON.parse(await readFile(join(at, "status.json"), "utf8")) as
        { worker?: unknown; connections?: unknown[] };
      assert.equal(status.connections?.length ?? 0, expected);
      assert.equal(status.worker === undefined, expected === 1);
      assert.equal(sent.length, 1);
    }
  });

  it("prints a named connection's log and the usage records", async () => {
    const line = {
      connection: "acme", job: jobId, kind: "verification",
      startedAt: "2026-11-30T10:00:00.000Z", endedAt: "2026-11-30T10:05:00.000Z",
    };
    const dir = await hostDirWith({
      [`connections/acme/logs/${jobId}.log`]: "customer step\n",
      "connections/empty/tools/x": "",
      "usage.jsonl": `${JSON.stringify(line)}\n`,
    });
    const log = io();
    assert.equal(await runHost(["log", jobId], log.io, deps(dir)), 0);
    assert.equal(log.out(), "customer step\n");
    const missing = io();
    const other = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    assert.equal(await runHost(["log", other], missing.io, deps(dir)), 1);
    assert.match(missing.err(), /HOST_LOG_MISSING/);
    const usage = io();
    assert.equal(await runHost(["status", "--usage"], usage.io, deps(dir)), 0);
    const { connection, ...job } = line;
    assert.deepEqual(JSON.parse(usage.out()),
      { connections: [{ id: connection, jobs: [job] }] });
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

describe("nibfin host run with a leftover codex entry (R5.107)", () => {
  const start = async (providers: object, slots?: number) => {
    const dir = await hostDirWith({
      "settings.json": JSON.stringify({ ...settingsJson, slots, providers }),
      "host-key": "key-1\n",
    });
    let events: ConnectionEvents | undefined;
    const sent: string[] = [];
    let stop: (() => void) | undefined;
    const h = io();
    const running = runHost(["run"], h.io, deps(dir, {
      fetch: fakeFetch().fetch,
      dial: (_url, _key, connectionEvents) => {
        events = connectionEvents;
        return { send: (text) => sent.push(text), ping: () => {}, terminate: () => {} };
      },
      after: manualTimers().after,
      podman: fakePodman((args) =>
        args[0] === "ps"
          ? { exitCode: 125, stderr: "no service\n" }
          : { exitCode: args[1] === "exists" ? 1 : 0 }).run,
      wait: () => Promise.resolve(),
      onSignal: (resolve) => {
        stop = resolve;
      },
      exit: () => {},
    }));
    for (let i = 0; i < 100 && events === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    events!.open();
    stop!();
    await running;
    return { out: h.out(), sent };
  };

  it("logs the skip once and serves the other providers", async () => {
    const { out, sent } = await start({ codex: {}, claude: {} }, 2);
    assert.equal(out.match(/skipped the codex provider/g)?.length, 1);
    assert.doesNotMatch(out, /station add claude/);
    assert.match(sent[0], /"station":\{"jobs":2,"providers":\["claude"\]\}/);
  });

  it("runs without a provider when codex was the only one", async () => {
    const { out, sent } = await start({ codex: {} }, 2);
    assert.match(out, /skipped the codex provider.*run gh nibfin station add claude/);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0], /"station"/);
  });
});
