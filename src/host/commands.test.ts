// The command files between nibfin-host and the host's runner (README.md, "Commands
// from MCP"), and `nibfin host run` with a runner and without.
import assert from "node:assert/strict";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { maxResultBytes } from "../worker/command.ts";
import { defaultHostCliDeps, runHost } from "./cli.ts";
import { commandsDir, HostCommands, readRunner } from "./commands.ts";
import {
  fakeFetch,
  fakePodman,
  jobId,
  manualTimers,
  otherJobId,
  type Reply,
  settingsJson,
} from "./fixtures.test.ts";
import type { ConnectionEvents } from "./link.ts";
import { WorkerApi } from "./worker-api.ts";

const request = { id: jobId, command: "jobs", value: 4, mode: "plan" };
const done = () => Response.json({ state: "done" });
const status = (code: number) => Response.json({ code: "X" }, { status: code });

async function until(found: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400 && !(await found()); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(await found());
}

/** The files of the commands directory, in order. */
const files = async (dir: string) => (await readdir(commandsDir(dir))).sort();

const read = async (dir: string, name: string) =>
  await readFile(join(commandsDir(dir), name), "utf8");

const write = (dir: string, name: string, text: string) =>
  writeFile(join(commandsDir(dir), name), text);

async function harness(...replies: Reply[]) {
  const dir = await makeTempDir("host-commands-");
  await mkdir(commandsDir(dir));
  const lines: string[] = [];
  const log = (line: string) => void lines.push(line);
  const fetch = fakeFetch(...replies);
  const commands = new HostCommands(dir, log);
  const worker = (base: string) => new WorkerApi(
    { base, key: "KEY", fetch: fetch.fetch, wait: () => Promise.resolve(), log });
  commands.add(null, worker("https://own.example"));
  commands.add("org", worker("https://org.example"));
  const posted = () => fetch.requests.map(({ url, init }) =>
    [url, JSON.parse(init.body as string) as unknown]);
  return { dir, lines, log, commands, fetch, posted };
}

describe("runner.json", () => {
  it("names the runner, or none", async () => {
    const h = await harness();
    assert.equal(await readRunner(h.dir, h.log), undefined);
    assert.deepEqual(h.lines, []);
    await write(h.dir, "runner.json", '{"version":"0.9.0"}');
    assert.deepEqual(await readRunner(h.dir, h.log), { version: "0.9.0" });
    for (const text of ["not json", "null", '{"version":""}']) {
      await write(h.dir, "runner.json", text);
      assert.equal(await readRunner(h.dir, h.log), undefined, text);
    }
    assert.equal(h.lines.length, 3);
    await rm(join(commandsDir(h.dir), "runner.json"));
    await mkdir(join(commandsDir(h.dir), "runner.json"));
    assert.equal(await readRunner(h.dir, h.log), undefined);
    assert.match(h.lines.at(-1)!, /^Could not read commands\/runner\.json/);
  });
});

describe("a command message", () => {
  it("is written once for the runner", async () => {
    const h = await harness();
    await h.commands.receive("org", { type: "command", ...request });
    await h.commands.receive(null, { type: "command", ...request, value: 5 });
    assert.deepEqual(await files(h.dir), [`${jobId}.json`]);
    assert.deepEqual(JSON.parse(await read(h.dir, `${jobId}.json`)),
      { ...request, connection: "org" });
  });

  it("is answered as refused when it is no known command", async () => {
    const h = await harness(done());
    await h.commands.receive(null, { type: "command", ...request, command: "pause" });
    await h.commands.receive(null, { type: "command", ...request, id: "../x" });
    assert.deepEqual(await files(h.dir), []);
    assert.deepEqual(h.posted(), [[
      `https://own.example/hosts/commands/${jobId}/done`,
      { result: { state: "refused", code: "COMMAND_INVALID" } },
    ]]);
  });

  it("is logged when its file cannot be linked", async () => {
    const h = await harness();
    const failing = mock.method(fs, "link", () => Promise.reject(new Error("no links")));
    syncBuiltinESMExports();
    try {
      await h.commands.receive(null, { type: "command", ...request });
    } finally {
      failing.mock.restore();
      syncBuiltinESMExports();
    }
    assert.match(h.lines.at(-1)!, /^Could not take command .*no links/);
    assert.deepEqual(await files(h.dir), []);
  });

  it("is logged when it cannot be written", async () => {
    const h = await harness();
    await rm(commandsDir(h.dir), { recursive: true });
    await h.commands.receive(null, { type: "command", ...request });
    assert.match(h.lines.at(-1)!, /^Could not take command/);
    await h.commands.deliver();
    assert.match(h.lines.at(-1)!, /^Could not list the commands/);
  });
});

describe("posting results", () => {
  const requestFile = (connection: string | null) =>
    JSON.stringify({ ...request, connection });
  const result = { state: "done", output: "ok" };

  it("posts to the request's connection and deletes both files", async () => {
    const h = await harness(done());
    await write(h.dir, `${jobId}.json`, requestFile("org"));
    await write(h.dir, `${jobId}.result.json`, JSON.stringify(result));
    // A request without a result waits, and other files are not results.
    await write(h.dir, `${otherJobId}.json`, requestFile(null));
    await write(h.dir, "x.result.json", "{}");
    await Promise.all([h.commands.deliver(), h.commands.deliver()]);
    assert.deepEqual(h.posted(),
      [[`https://org.example/hosts/commands/${jobId}/done`, { result }]]);
    assert.deepEqual(await files(h.dir), [`${otherJobId}.json`, "x.result.json"]);
  });

  it("deletes a result whose request is gone, without posting it", async () => {
    const h = await harness();
    await write(h.dir, `${jobId}.result.json`, "{}");
    await h.commands.deliver();
    assert.deepEqual(await files(h.dir), []);
  });

  it("deletes what the Worker no longer takes", async () => {
    for (const code of [401, 403, 404]) {
      const h = await harness(status(code), status(code), status(code), status(code));
      await write(h.dir, `${jobId}.json`, requestFile(null));
      await write(h.dir, `${jobId}.result.json`, JSON.stringify(result));
      await h.commands.deliver();
      assert.deepEqual(await files(h.dir), [], `${code}`);
    }
  });

  it("keeps the files after any other failure, and posts them again", async () => {
    const h = await harness(
      status(500), status(500), status(500), status(500),
      "down", "down", "down", "down", done());
    await write(h.dir, `${jobId}.json`, requestFile(null));
    await write(h.dir, `${jobId}.result.json`, JSON.stringify(result));
    await h.commands.deliver();
    await h.commands.deliver();
    assert.equal((await files(h.dir)).length, 2);
    await h.commands.deliver();
    assert.deepEqual(await files(h.dir), []);
  });

  it("logs a request it cannot read and goes on", async () => {
    const h = await harness();
    await mkdir(join(commandsDir(h.dir), `${jobId}.json`));
    await write(h.dir, `${jobId}.result.json`, "{}");
    await h.commands.deliver();
    assert.match(h.lines.at(-1)!, /^Could not post the result of/);
    assert.equal((await files(h.dir)).length, 2);
  });

  it("keeps the files of a connection it does not have", async () => {
    const h = await harness();
    await write(h.dir, `${jobId}.json`, "not json");
    await write(h.dir, `${jobId}.result.json`, JSON.stringify(result));
    await h.commands.deliver();
    assert.equal((await files(h.dir)).length, 2);
    assert.match(h.lines.at(-1)!, /^No connection of this host/);
  });

  it("posts a failure for a result it cannot use", async () => {
    const large = JSON.stringify({ state: "done", output: "x".repeat(maxResultBytes) });
    for (const text of ["not json", "[]", '{"output":1}', large]) {
      const h = await harness(done());
      await write(h.dir, `${jobId}.json`, requestFile(null));
      await write(h.dir, `${jobId}.result.json`, text);
      await h.commands.deliver();
      assert.deepEqual(h.posted()[0][1],
        { result: { state: "failed", code: "COMMAND_RESULT_INVALID" } });
    }
  });

  it("posts a result as the runner writes it, and logs a failing watch", async () => {
    const h = await harness(done());
    const watcher = (await h.commands.watch())!;
    try {
      await write(h.dir, `${jobId}.json`, requestFile(null));
      await write(h.dir, `${jobId}.result.json`, JSON.stringify(result));
      await until(async () => (await files(h.dir)).length === 0);
      watcher.emit("error", new Error("gone"));
      assert.match(h.lines.at(-1)!, /^Could not watch the commands directory/);
    } finally {
      watcher.close();
    }
  });

  it("logs a watch that cannot start", async () => {
    const h = await harness();
    const failing = mock.method(nodeFs, "watch", () => {
      throw new Error("ENOSPC");
    });
    syncBuiltinESMExports();
    try {
      assert.equal(await h.commands.watch(), undefined);
    } finally {
      failing.mock.restore();
      syncBuiltinESMExports();
    }
    assert.match(h.lines.at(-1)!, /^Could not watch the commands directory: .*ENOSPC/);
  });
});

describe("nibfin host run with commands", () => {
  const own = {
    id: "org", kind: "own", worker: "https://org.example", installation: 6, user: 42,
  };
  const hosting = {
    id: "acme", worker: "https://acme.example", installation: 5, user: 7,
  };

  /** `runnerFile` is the content of `runner.json`, or whether there is the usual one. */
  async function start(
    runnerFile: boolean | string,
    replies: Reply[] = [],
    connections: object[] = [own, hosting],
  ) {
    const dir = await makeTempDir("host-commands-run-");
    // A file in the directory's place can be neither created nor watched.
    if (runnerFile === "no directory") {
      await writeFile(commandsDir(dir), "");
    } else {
      await mkdir(commandsDir(dir));
    }
    await mkdir(join(dir, "host-keys"));
    await writeFile(join(dir, "settings.json"),
      JSON.stringify({ ...settingsJson, connections }));
    for (const name of ["host-key", "host-keys/org", "host-keys/acme"]) {
      await writeFile(join(dir, name), `secret-key\n`);
    }
    if (runnerFile !== false && runnerFile !== "no directory") {
      await write(dir, "runner.json",
        runnerFile === true ? '{"version":"1.0.0"}' : runnerFile);
    }
    const links: Array<{ events: ConnectionEvents; sent: string[] }> = [];
    const fetch = fakeFetch(...replies);
    const out: string[] = [];
    let stop: (() => void) | undefined;
    const running = runHost(
      ["run"],
      { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => out.push(t) } },
      {
        ...defaultHostCliDeps,
        env: { NIBFIN_HOST_DIR: dir, PATH: "/bin" },
        fetch: fetch.fetch,
        podman: fakePodman(() => ({ exitCode: 0, stdout: "[]" })).run,
        after: manualTimers().after,
        wait: () => Promise.resolve(),
        dial: (_url, _key, events) => {
          const sent: string[] = [];
          links.push({ events, sent });
          return { send: (t) => sent.push(t), ping: () => {}, terminate: () => {} };
        },
        onSignal: (resolve) => {
          stop = resolve;
        },
        exit: () => undefined,
      },
    );
    await until(() => links.length === connections.length + 1 && stop !== undefined);
    for (const link of links) {
      link.events.open();
    }
    const end = async () => {
      stop!();
      assert.equal(await running, 0);
    };
    return { dir, links, fetch, out, end };
  }

  const message = JSON.stringify({ type: "command", ...request });

  it("declares the runner and takes commands on its owner's connections", async () => {
    const h = await start(true, [done()]);
    const [own, org, acme] = h.links;
    const declared = h.links.map((link) =>
      (JSON.parse(link.sent[0]) as { runner?: object }).runner);
    assert.deepEqual(declared, [{ version: "1.0.0" }, { version: "1.0.0" }, undefined]);
    acme.events.message(message);
    org.events.message(message);
    await until(async () => (await files(h.dir)).includes(`${jobId}.json`));
    assert.equal(
      (JSON.parse(await read(h.dir, `${jobId}.json`)) as { connection: string })
        .connection, "org");
    own.events.message('{"type":"other"}');
    await write(h.dir, `${jobId}.result.json`, '{"state":"done"}');
    await until(async () => (await files(h.dir)).length === 1);
    assert.equal(h.fetch.requests[0].url,
      `https://org.example/installations/6/hosts/commands/${jobId}/done`);
    await h.end();
    assert.doesNotMatch(h.out.join(""), /secret-key/);
  });

  const starting = '{"version":"1.0.0","starts":true}';
  const runnerSaid = (link: { sent: string[] }) =>
    (JSON.parse(link.sent[0]) as { runner?: object }).runner;

  it("declares no start files beside an own connection, yet reports them", async () => {
    const h = await start(starting, [done(), done()]);
    const [, org] = h.links;
    assert.deepEqual(h.links.map(runnerSaid),
      [{ version: "1.0.0" }, { version: "1.0.0" }, undefined]);
    org.events.message(message);
    await until(async () => (await files(h.dir)).includes(`${jobId}.json`));
    await write(h.dir, `${jobId}.started.json`,
      '{"started_at":"2026-12-21T04:05:06Z"}');
    await until(async () => !(await files(h.dir)).includes(`${jobId}.started.json`));
    assert.equal(h.fetch.requests[0].url,
      `https://org.example/installations/6/hosts/commands/${jobId}/started`);
    // A start file written again goes with the result.
    await write(h.dir, `${jobId}.started.json`, "{}");
    await write(h.dir, `${jobId}.result.json`, '{"state":"done"}');
    await until(async () => (await files(h.dir)).join() === "runner.json");
    await h.end();
  });

  it("declares start files with one connection that takes commands", async () => {
    const h = await start(starting, [], [hosting]);
    assert.deepEqual(h.links.map(runnerSaid),
      [{ version: "1.0.0", starts: true }, undefined]);
    await h.end();
  });

  it("starts and connects when the commands directory cannot be watched", async () => {
    const h = await start("no directory");
    assert.equal("runner" in (JSON.parse(h.links[0].sent[0]) as object), false);
    await h.end();
    assert.match(h.out.join(""), /Could not watch the commands directory/);
  });

  it("declares none and ignores commands without a runner", async () => {
    const h = await start(false);
    h.links[0].events.message(message);
    assert.equal("runner" in (JSON.parse(h.links[0].sent[0]) as object), false);
    await h.end();
    assert.deepEqual(await files(h.dir), []);
    assert.match(h.out.join(""), /Ignored a Worker message that is not a job/);
  });
});
