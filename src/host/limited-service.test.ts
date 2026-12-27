// What the service declares and shows for hosting connections whose Worker says that
// the station may run their agent jobs.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { defaultHostCliDeps, runHost } from "./cli.ts";
import { fakePodman, manualTimers, settingsJson } from "./fixtures.test.ts";
import type { ConnectionEvents } from "./link.ts";

const connection = (id: string, installation: number) =>
  ({ id, worker: `https://${id}.example`, installation, user: installation });

const answer = JSON.stringify({ type: "station", agentJobs: true });

/** Runs the service with `extra` over the settings; every link is opened. */
async function service(extra: object, ids: readonly string[]) {
  const dir = await makeTempDir("host-limited-");
  const settings = { ...settingsJson, ...extra };
  await writeFile(join(dir, "settings.json"), JSON.stringify(settings));
  await mkdir(join(dir, "host-keys"));
  await writeFile(join(dir, "host-key"), "key-default\n");
  for (const id of ids) {
    await writeFile(join(dir, "host-keys", id), `key-${id}\n`);
  }
  const links = new Map<string, { events: ConnectionEvents; sent: string[] }>();
  const out: string[] = [];
  const timers = manualTimers();
  let stop: (() => void) | undefined;
  const count = ids.length + (settings.worker === undefined ? 0 : 1);
  const running = runHost(["run"], {
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => out.push(text) },
  }, {
    ...defaultHostCliDeps,
    env: { NIBFIN_HOST_DIR: dir, PATH: "/bin" },
    podman: fakePodman(() => ({ exitCode: 0, stdout: "[]" })).run,
    after: timers.after,
    dial: (_url, key, events) => {
      const sent: string[] = [];
      links.set(key.slice("key-".length), { events, sent });
      return { send: (text) => sent.push(text), ping: () => {}, terminate: () => {} };
    },
    onSignal: (resolve) => {
      stop = resolve;
    },
    exit: () => undefined,
  });
  for (let i = 0; i < 200 && links.size < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  for (const link of links.values()) {
    link.events.open();
  }
  const link = (id: string) => links.get(id)!;
  const hello = (id: string) => JSON.parse(link(id).sent.at(-1)!) as {
    station?: { jobs: number; providers: string[] };
    verifyOnly?: true;
  };
  const connections = async () => (JSON.parse(
    await readFile(join(dir, "status.json"), "utf8")) as
    { connections: Array<{ id: string; code?: string }> }).connections
    .map(({ id, code }) => [id, code]);
  return {
    link, hello, connections,
    /** Loses `id`'s socket; `reopen` dials and opens the next one. */
    lose: (id: string) => link(id).events.close(1006, undefined, undefined),
    reopen: (id: string) => {
      timers.advance(1000);
      link(id).events.open();
    },
    shared: () => out.join("").match(/HOST_LOGIN_SHARED/g)?.length ?? 0,
    end: async () => {
      stop!();
      assert.equal(await running, 0);
    },
  };
}

const unanswered = { station: undefined, verifyOnly: true };
const declared = ({ station, verifyOnly }: { station?: object; verifyOnly?: true }) =>
  ({ station, verifyOnly });

describe("the service with a limited hosting connection", () => {
  it("declares its jobs after the answer, for each socket anew", async () => {
    const h = await service(
      { worker: undefined, connections: [connection("acme", 5)] }, ["acme"]);
    assert.deepEqual(declared(h.hello("acme")), unanswered);
    h.link("acme").events.message(
      JSON.stringify({ type: "station", agentJobs: "yes" }));
    assert.equal(h.link("acme").sent.length, 1);
    h.link("acme").events.message(answer);
    assert.deepEqual(declared(h.hello("acme")), {
      station: { jobs: 3, providers: ["scripted", "claude"] },
      verifyOnly: undefined,
    });
    // The answer to the second `hello` changes nothing.
    h.link("acme").events.message(answer);
    assert.equal(h.link("acme").sent.length, 2);
    assert.deepEqual(await h.connections(), [["acme", undefined]]);
    h.lose("acme");
    h.reopen("acme");
    assert.deepEqual(declared(h.hello("acme")), unanswered);
    assert.equal(h.shared(), 0);
    await h.end();
  });

  it("refuses agent jobs of two limited connections, and says why", async () => {
    const h = await service({
      worker: undefined,
      connections: [connection("acme", 5), connection("beta", 6)],
    }, ["acme", "beta"]);
    for (const id of ["acme", "beta"]) {
      h.link(id).events.message(answer);
      h.link(id).events.message(answer);
      assert.deepEqual(declared(h.hello(id)),
        { station: undefined, verifyOnly: undefined });
    }
    assert.equal(h.shared(), 2);
    assert.deepEqual(await h.connections(),
      [["acme", "HOST_LOGIN_SHARED"], ["beta", "HOST_LOGIN_SHARED"]]);
    h.lose("acme");
    assert.deepEqual(await h.connections(),
      [["acme", undefined], ["beta", "HOST_LOGIN_SHARED"]]);
    await h.end();
  });

  it("keeps no agent place for it beside the owner's connection", async () => {
    const h = await service(
      { connections: [connection("acme", 5)] }, ["acme"]);
    h.link("acme").events.message(answer);
    const sent = h.link("default").sent.length;
    h.link("acme").events.message(
      JSON.stringify({ type: "waiting", agent: true, verification: false }));
    assert.equal(h.link("default").sent.length, sent);
    assert.equal(h.hello("default").station?.jobs, 3);
    assert.deepEqual(await h.connections(), [["acme", "HOST_LOGIN_SHARED"]]);
    await h.end();
  });
});
