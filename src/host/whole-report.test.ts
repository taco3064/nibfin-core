// What a station says of its whole job limit, and whether its places are shared between
// App installations.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { defaultHostCliDeps, runHost } from "./cli.ts";
import { fakePodman, manualTimers, settingsJson } from "./fixtures.test.ts";
import { type ConnectionEvents, helloMessage } from "./link.ts";

const connection = (id: string, installation: number) => ({
  id,
  kind: "own",
  worker: `https://${id}.example`,
  installation,
  user: settingsJson.user,
});

/** The `whole` of each connection's `hello`, for a service over `extra` settings. */
async function declared(extra: object, ids: readonly string[]) {
  const dir = await makeTempDir("host-whole-");
  const settings = { ...settingsJson, ...extra };
  await writeFile(join(dir, "settings.json"), JSON.stringify(settings));
  await writeFile(join(dir, "host-key"), "key-default\n");
  await mkdir(join(dir, "host-keys"));
  for (const id of ids) {
    await writeFile(join(dir, "host-keys", id), `key-${id}\n`);
  }
  const links = new Map<string, { events: ConnectionEvents; sent: string[] }>();
  let stop: (() => void) | undefined;
  const sink = { write: () => true };
  const running = runHost(["run"], { stdout: sink, stderr: sink }, {
    ...defaultHostCliDeps,
    env: { NIBFIN_HOST_DIR: dir, PATH: "/bin" },
    podman: fakePodman(() => ({ exitCode: 0, stdout: "[]" })).run,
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
  });
  const ready = () => links.size > ids.length && stop !== undefined;
  for (let i = 0; i < 200 && !ready(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const whole = [...links.values()].map(({ events, sent }) => {
    events.open();
    return (JSON.parse(sent[0]) as { whole: unknown }).whole;
  });
  stop!();
  assert.equal(await running, 0);
  return whole;
}

describe("the station's whole in hello", () => {
  it("is left out when not given", () => {
    const without = helloMessage({ jobs: 0, providers: [], verificationSlots: 1 });
    assert.doesNotMatch(without, /whole/);
  });

  it("is not shared for one installation", async () => {
    assert.deepEqual(await declared({}, []), [{ jobs: 3, shared: false }]);
  });

  it("is not shared for one installation on two Workers", async () => {
    const connections = [connection("org", settingsJson.installation)];
    const one = { jobs: 3, shared: false };
    assert.deepEqual(await declared({ connections }, ["org"]), [one, one]);
  });

  it("is shared on every connection once two installations are served", async () => {
    const connections =
      [connection("org", settingsJson.installation), connection("team", 9)];
    const one = { jobs: 3, shared: true };
    assert.deepEqual(
      await declared({ connections }, ["org", "team"]), [one, one, one]);
  });
});
