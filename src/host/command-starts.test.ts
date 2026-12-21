// The start files of host commands: what nibfin-host declares and what it reports.
import assert from "node:assert/strict";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { declaredRunner, reportStarts } from "./command-starts.ts";
import { commandsDir, HostCommands } from "./commands.ts";
import { fakeFetch, jobId, otherJobId, type Reply } from "./fixtures.test.ts";
import type { HostSettings } from "./settings.ts";
import { WorkerApi } from "./worker-api.ts";

const startedAt = "2026-12-21T04:05:06.123456789Z";
const startFile = `${jobId}.started.json`;
const route = `/hosts/commands/${jobId}/started`;
const ok = () => Response.json({ state: "started" });
const status = (code: number) => Response.json({ code: "X" }, { status: code });
const four = (code: number) => [status(code), status(code), status(code), status(code)];

async function until(found: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400 && !(await found()); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(await found());
}

async function harness(...replies: Reply[]) {
  const dir = await makeTempDir("host-starts-");
  await mkdir(commandsDir(dir));
  const lines: string[] = [];
  const log = (line: string) => void lines.push(line);
  const fetch = fakeFetch(...replies);
  const commands = new HostCommands(dir, log);
  const worker = (base: string) => new WorkerApi(
    { base, key: "KEY", fetch: fetch.fetch, wait: () => Promise.resolve(), log });
  commands.add(null, worker("https://own.example"));
  commands.add("org", worker("https://org.example"));
  const write = (name: string, text: string) =>
    writeFile(join(commandsDir(dir), name), text);
  const request = (connection: string | null, id = jobId) =>
    write(`${id}.json`, JSON.stringify({ id, connection }));
  const start = (id = jobId) =>
    write(`${id}.started.json`, JSON.stringify({ started_at: startedAt }));
  const files = async () => (await readdir(commandsDir(dir))).sort();
  const posted = () => fetch.requests.map(({ url, init }) =>
    [url, JSON.parse(init.body as string) as unknown]);
  return { dir, lines, commands, write, request, start, files, posted };
}

describe("the declared runner", () => {
  const runner = { version: "1.0.0", starts: true as const };
  const own = { id: "org", kind: "own" };
  const hosting = { id: "acme" };
  const declared = (connections: object[], found = runner) =>
    declaredRunner(
      { connections: [{}, ...connections] } as HostSettings, found);

  it("reports starts only with one connection that takes commands", () => {
    assert.deepEqual(declared([]), runner);
    assert.deepEqual(declared([hosting]), runner);
    assert.deepEqual(declared([own]), { version: "1.0.0" });
    assert.deepEqual(declared([own, hosting]), { version: "1.0.0" });
    assert.deepEqual(declaredRunner({ connections: [{}] } as HostSettings,
      { version: "1.0.0" }), { version: "1.0.0" });
    assert.equal(declaredRunner({ connections: [{}] } as HostSettings, undefined),
      undefined);
  });
});

describe("reporting starts", () => {
  it("posts to the request's connection and deletes the start file only", async () => {
    const h = await harness(ok());
    await h.request("org");
    await h.start();
    await h.write("x.started.json", "{}");
    await Promise.all([h.commands.deliver(), h.commands.deliver()]);
    assert.deepEqual(h.posted(),
      [[`https://org.example${route}`, { started_at: startedAt }]]);
    assert.deepEqual(await h.files(), [`${jobId}.json`, "x.started.json"]);
  });

  it("deletes a start file whose request is gone", async () => {
    const h = await harness();
    await h.start();
    await h.commands.deliver();
    assert.deepEqual(await h.files(), []);
    assert.deepEqual(h.posted(), []);
  });

  it("leaves a start to the delivery of its result", async () => {
    const h = await harness(...four(500));
    await h.request(null);
    await h.start();
    await h.write(`${jobId}.result.json`, '{"state":"done"}');
    await h.commands.deliver();
    assert.deepEqual(h.posted().map(([url]) => url),
      Array(4).fill(`https://own.example/hosts/commands/${jobId}/done`));
    assert.equal((await h.files()).length, 3);
  });

  it("deletes a start file without a start time, and says so", async () => {
    for (const text of ["not json", "null", "{}", '{"started_at":"now"}']) {
      const h = await harness();
      await h.request(null);
      await h.write(startFile, text);
      await h.commands.deliver();
      assert.deepEqual(await h.files(), [`${jobId}.json`], text);
      assert.match(h.lines.at(-1)!, /holds no start time/);
      assert.deepEqual(h.posted(), []);
    }
  });

  it("drops a report the Worker will not take", async () => {
    for (const code of [400, 401, 403, 404]) {
      const h = await harness(...four(code));
      await h.request(null);
      await h.start();
      await h.commands.deliver();
      assert.deepEqual(await h.files(), [`${jobId}.json`], `${code}`);
    }
  });

  it("keeps a failed report for the next event, beside other files", async () => {
    const h = await harness(...four(500), "down", "down", "down", "down", ok());
    await h.request(null);
    await h.start();
    await h.commands.deliver();
    assert.match(h.lines.at(-1)!, /answered 500 to the start/);
    await h.commands.deliver();
    assert.match(h.lines.at(-1)!, /^Could not report the start of/);
    assert.equal((await h.files()).length, 2);
    await h.commands.deliver();
    assert.deepEqual(await h.files(), [`${jobId}.json`]);
  });

  it("goes on after a file it cannot read", async () => {
    const h = await harness(ok());
    await mkdir(join(commandsDir(h.dir), `${jobId}.json`));
    await h.start();
    await h.request(null, otherJobId);
    await h.start(otherJobId);
    await h.commands.deliver();
    assert.equal(h.posted().length, 1);
    assert.ok(h.lines.some((line) => line.startsWith("Could not report the start")));
  });

  it("skips a start file that is gone by the time it is read", async () => {
    const h = await harness();
    await h.request(null);
    await h.start();
    const listed = await h.files();
    await rm(join(commandsDir(h.dir), startFile));
    await reportStarts(
      { dir: commandsDir(h.dir), workers: new Map(), log: () => {} }, listed);
    assert.deepEqual(h.posted(), []);
  });

  it("keeps the start of a connection it does not have", async () => {
    const h = await harness();
    await h.write(`${jobId}.json`, "not json");
    await h.start();
    await h.commands.deliver();
    assert.equal((await h.files()).length, 2);
    assert.match(h.lines.at(-1)!, /^No connection of this host takes the start/);
  });

  it("does not hold back a result while a report fails", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await harness();
    const posted: string[] = [];
    h.commands.add(null, {
      call: async (_method: string, path: string) => {
        posted.push(path);
        if (path === route) {
          await gate;
          return { status: 500, body: null };
        }
        return { status: 200, body: null };
      },
    } as unknown as WorkerApi);
    await h.request(null);
    await h.start();
    const first = h.commands.deliver();
    await until(() => posted.length === 1);
    await h.request(null, otherJobId);
    await h.write(`${otherJobId}.result.json`, '{"state":"done"}');
    const second = h.commands.deliver();
    await until(() => posted.length === 2);
    assert.equal(posted[1], `/hosts/commands/${otherJobId}/done`);
    release();
    await Promise.all([first, second]);
  });

  it("reports a start file as the runner writes it", async () => {
    const h = await harness(ok());
    await h.request(null);
    const watcher = (await h.commands.watch())!;
    try {
      await h.start();
      await until(async () => (await h.files()).length === 1);
    } finally {
      watcher.close();
    }
  });
});
