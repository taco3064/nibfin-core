import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { fakePodman, type PodmanReply } from "./fixtures.test.ts";
import { JobLog } from "./job-log.ts";
import { Podman } from "./podman.ts";
import { findStarted, startContainer } from "./start-container.ts";

const ok = (stdout = ""): PodmanReply => ({ exitCode: 0, stdout });
const failed = (stderr: string): PodmanReply => ({ exitCode: 126, stderr });
const uidMap = failed("Error: opening file `/proc/9/uid_map` for writing: ghs_one\n");
const gone: PodmanReply = { exitCode: 1 };
const created = "false 0 false created\n";
const running = "true 0 false running\n";

/**
 * A fake Podman over the replies each command gives in turn: `run`, `exists`,
 * `inspect` and `rm`. A command without a reply left succeeds with no output.
 */
async function world(replies: Record<string, PodmanReply[]>) {
  const fake = fakePodman((args) => {
    const command = args[0] === "container" ? args[1] : args[0];
    return replies[command]?.shift() ?? ok();
  });
  const path = join(await makeTempDir("host-start-"), "job.log");
  const log = new JobLog(path, () => 0);
  log.mask("ghs_one");
  const waits: number[] = [];
  const podman = new Podman(fake.run, {});
  const start = () => startContainer(podman, "c", {
    args: ["image"],
    env: { NIBFIN_GITHUB_TOKEN: "ghs_one" },
    wait: (seconds) => {
      waits.push(seconds);
      return Promise.resolve();
    },
    log,
  });
  const calls = () => fake.calls.map((c) => c.args.join(" "));
  const runs = () => calls().filter((c) => c.startsWith("run ")).length;
  const text = () => readFile(path, "utf8");
  return { podman, log, start, waits, calls, runs, text };
}

describe("startContainer", () => {
  it("retries a failed user namespace setup after 1, 4 and 9 seconds", async () => {
    for (const file of ["ping_group_range", "uid_map", "gid_map"]) {
      const error = failed(`Error: write /proc/1/${file}: denied\n`);
      const w = await world({
        run: [error, error, error], exists: [ok(), gone, gone], inspect: [ok(created)],
      });
      await w.start();
      assert.deepEqual(w.waits, [1, 4, 9]);
      assert.equal(w.runs(), 4);
      // Only the first try left a container, which was removed without force.
      assert.deepEqual(w.calls().filter((c) => c.startsWith("rm ")),
        ["rm --ignore c"]);
      assert.match(await w.text(), /podman run \(retry 3 of 3\): .*; waiting 9 s/);
    }
  });

  it("throws the last try's error once no retry is left, masked", async () => {
    const last = failed("Error: gid_map: last\n");
    const w = await world({
      run: [uidMap, uidMap, uidMap, last], exists: [gone, gone, gone],
    });
    await assert.rejects(w.start(), /HOST_CONTAINER_START_FAILED|gid_map: last/);
    assert.equal(w.runs(), 4);
    const text = await w.text();
    assert.doesNotMatch(text, /ghs_one/);
    assert.match(text, /gid_map: last; no retry is left/);
  });

  it("tries any other failure once", async () => {
    for (const stderr of ["Error: no space\n", "Error: newuidmap: denied\n"]) {
      const w = await world({ run: [failed(stderr)] });
      await assert.rejects(w.start(), /did not start/);
      assert.equal(w.runs(), 1);
      assert.deepEqual(w.waits, []);
    }
    const podman = new Podman(() => Promise.reject(new Error("no uid_map client")), {});
    const { log } = await world({});
    await assert.rejects(startContainer(podman, "c", {
      args: [], env: {}, wait: () => assert.fail(), log,
    }), /no uid_map client/);
  });

  it("starts no second container when the first one did start", async () => {
    const w = await world({ run: [uidMap], inspect: [ok(running)] });
    await w.start();
    assert.equal(w.runs(), 1);
    assert.deepEqual(w.waits, []);
    assert.match(await w.text(), /The container c did start despite: /);
  });

  it("keeps the start error when Podman cannot tell what started", async () => {
    const w = await world({
      run: [uidMap], exists: [{ exitCode: 125, stderr: "down\n" }],
    });
    await assert.rejects(w.start(), /did not start/);
    assert.equal(w.runs(), 1);
    assert.match(await w.text(), /Not starting c again: HOST_PODMAN_FAILED/);
  });

  it("starts nothing when the wait ends the run", async () => {
    const w = await world({ run: [uidMap], exists: [gone] });
    await assert.rejects(startContainer(w.podman, "c", {
      args: [], env: {}, log: w.log,
      wait: () => Promise.reject(new Error("stopped")),
    }), /stopped/);
    assert.equal(w.runs(), 1);
  });
});

describe("findStarted", () => {
  const refused = { exitCode: 2, stderr: "container is running\n" };

  it("gives a started container and removes one that never started", async () => {
    for (const status of ["created", "initialized"]) {
      const w = await world({ inspect: [ok(`false 0 <no value> ${status}\n`)] });
      assert.equal(await findStarted(w.podman, "c", w.log), undefined);
      assert.equal(w.calls().at(-1), "rm --ignore c");
    }
    const w = await world({ exists: [ok(), gone], inspect: [ok(running)] });
    assert.equal((await findStarted(w.podman, "c", w.log))!.running, true);
    assert.equal(await findStarted(w.podman, "c", w.log), undefined);
    assert.ok(!w.calls().some((c) => c.startsWith("rm ")));
  });

  it("looks again when Podman refuses the removal", async () => {
    const started = await world({
      inspect: [ok(created), ok(running)], rm: [refused],
    });
    assert.equal((await findStarted(started.podman, "c", started.log))!.running, true);
    const removed = await world({
      exists: [ok(), gone], inspect: [ok(created)], rm: [refused],
    });
    assert.equal(await findStarted(removed.podman, "c", removed.log), undefined);
    const stuck = await world({
      inspect: [ok(created), ok(created)], rm: [refused],
    });
    await assert.rejects(findStarted(stuck.podman, "c", stuck.log),
      /podman rm --ignore failed/);
  });
});
