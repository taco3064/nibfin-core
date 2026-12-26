import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runImageCheck } from "../cli/image-check.ts";
import { agentJob, blobOf, harness, now } from "./drive-host.test.ts";
import { digestImage, jobId, otherJobId, type PodmanReply } from "./fixtures.test.ts";
import { checkArgs, images, write } from "./image-fixtures.test.ts";
import type { HostJob } from "./job.ts";
import { JobLog } from "./job-log.ts";
import { jobMounts } from "./official-layout.ts";
import { buildLimitMs } from "./project-image.ts";

const label = (name: string) => `io.github.taco3064.nibfin.${name}`;
const file = "FROM nibfin\nRUN apt-get install -y gcc\n";
const slicePath = "/user.slice/nibfin.slice";
const officialEnv = ["PATH=/usr/local/bin:/usr/bin", "NODE_VERSION=24"];

const verifyJob: HostJob = {
  id: otherJobId, repo: "octo/app", stage: "verify", writers: [],
  unconditional: true, verifyStage: { stage: "test", target: "c".repeat(40) },
};

interface Image {
  Id: string;
  Config: {
    Env: string[];
    Entrypoint: string[];
    WorkingDir: string;
    Labels: Record<string, string>;
  };
}

const official = (): Image => ({
  Id: "official",
  Config: {
    Env: [...officialEnv],
    Entrypoint: ["docker-entrypoint.sh"],
    WorkingDir: "/workspace",
    Labels: {},
  },
});

const ok = (stdout = ""): PodmanReply => ({ exitCode: 0, stdout });

/** Podman's images and containers, as far as a project build uses them. */
function imageStore() {
  const store = {
    official: official(),
    images: new Map<string, Image>(),
    external: [] as string[],
    own: ["running"],
    buildExit: 0,
    checkExit: 0,
    /** Changes the candidate a build produces. */
    change: (() => {}) as (image: Image) => void,
    refused: new Set<string>(),
    stuck: false,
    count: 0,
  };
  const answer = (args: readonly string[]): PodmanReply | undefined => {
    const [command, sub] = args;
    const last = args.at(-1)!;
    if (command === "image" && !args.includes("--format")) {
      if (sub === "exists") {
        return { exitCode: store.images.has(last) ? 0 : 1 };
      }
      if (sub === "inspect") {
        const found = last === digestImage ? store.official : store.images.get(last);
        return ok(JSON.stringify([found]));
      }
      if (sub === "rm") {
        if (store.refused.has(last)) {
          return { exitCode: 2 };
        }
        for (const [name, image] of store.images) {
          if (name === last || image.Id === last) {
            store.images.delete(name);
          }
        }
        return ok();
      }
    }
    if (command === "build") {
      // A build goes through the API, so the runtime reads the cgroup parent as a
      // cgroupfs path: a relative value lands at the root, which a rootless user cannot
      // write, and the leaf must lie strictly inside the slice.
      const parent = args[args.indexOf("--cgroup-parent") + 1];
      if (args.includes("--cgroup-parent") &&
        !parent.startsWith(`${slicePath}/`)) {
        return {
          exitCode: 125,
          stderr: `create cgroup ${parent}: Permission denied\n`,
        };
      }
      const labels = args.flatMap((arg, at) =>
        args[at - 1] === "--label" ? [arg.split(/=(.*)/).slice(0, 2)] : []);
      store.count += 1;
      const image = official();
      image.Id = `built${store.count}`;
      image.Config.Labels = Object.fromEntries(labels) as Record<string, string>;
      store.external.push(`build${store.count}`);
      if (store.buildExit !== 0) {
        const stdout = Array.from({ length: 60 }, (_, n) => `step ${n}\n`).join("");
        return { exitCode: store.buildExit, stdout, stderr: "Error: no gcc\n" };
      }
      store.external.pop();
      store.change(image);
      store.images.set(args[args.indexOf("--tag") + 1], image);
      return ok("STEP 1/2\n");
    }
    if (command === "run" && sub === "--rm") {
      return { exitCode: store.checkExit, stdout: "/opt/nibfin: the contents differ\n" };
    }
    if (command === "tag") {
      store.images.set(last, store.images.get(sub)!);
      return ok();
    }
    if (command === "untag") {
      store.images.delete(last);
      return ok();
    }
    if (command === "ps" && !args.includes("--filter")) {
      const ids = args.includes("--external")
        ? [...store.own, ...store.external]
        : store.own;
      return ok(JSON.stringify(ids.map((Id) => ({ Id }))));
    }
    if (command === "rm" && store.external.includes(last)) {
      if (store.stuck) {
        return { exitCode: 2, stderr: "busy\n" };
      }
      store.external.splice(store.external.indexOf(last), 1);
      return ok();
    }
    if (command === "images" && args.some((a) => a.includes("project-repo="))) {
      const repo = args[2].split("=").at(-1);
      return ok([...store.images]
        .filter(([, image]) => image.Config.Labels[label("project-repo")] === repo)
        .map(([name, image]) => `${image.Id} ${name.split(":")[0]}`)
        .join("\n"));
    }
    return undefined;
  };
  return { store, answer };
}

type Options = Parameters<typeof harness>[0];

async function setup(options: Options = {}, shared = imageStore()) {
  const h = await harness(options);
  h.world.containerfile = file;
  h.world.override = shared.answer;
  const calls = (command: string) =>
    h.podman.calls.filter((c) => c.args[0] === command).map((c) => c.args);
  const builds = () => calls("build");
  const started = () => calls("run").filter((args) => args[1] === "--detach");
  const run = async (job: HostJob = agentJob) => {
    h.host.handle(job);
    await h.host.idle();
  };
  const { answer } = shared;
  return { ...h, answer, store: shared.store, calls, builds, started, run };
}

const valueOf = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];
const initEntrypoint =
  "[\"/usr/bin/tini-static\",\"--\",\"/usr/local/bin/docker-entrypoint.sh\"]";

describe("Host: a repository without .nibfin/Containerfile", () => {
  it("runs the official image and builds nothing", async () => {
    const h = await setup();
    h.world.containerfile = undefined;
    await h.run();
    assert.deepEqual(h.builds(), []);
    assert.ok(h.started()[0].includes(digestImage));
    assert.equal(valueOf(h.started()[0], "--entrypoint"), initEntrypoint);
    assert.ok(!h.started()[0].includes("--user"));
    assert.match(await h.log(jobId), /No \.nibfin\/Containerfile: the official image/);
  });

  it("reads none for route, finish, repair and the verification pass", async () => {
    for (const stage of ["route", "finish", "repair", "verify"] as const) {
      const h = await setup();
      await h.run({ ...agentJob, stage, reason: undefined });
      assert.deepEqual(h.builds(), []);
      assert.ok(!h.gitCalls.some((call) => call.args.includes("ls-tree")));
    }
  });
});

describe("Host: a project image", () => {
  it("builds on the official image, checks it and runs the job in it", async () => {
    const h = await setup();
    // With a Proposal, so that every mount of an agent job is there.
    h.proposals.push({
      project: { id: jobId, name: "Plan" }, version: 1, markdown: "## 1. Goals\n",
    });
    await h.run();
    const [build] = h.builds();
    const base = digestImage.split("@")[1];
    assert.equal(valueOf(build, "--from"), digestImage);
    assert.ok(build.includes("--pull=never"));
    for (const expected of [
      `${label("project-repo")}=octo/app`,
      `${label("project-base")}=${base}`,
      `${label("project-containerfile")}=${blobOf(file)}`,
      `${label("user")}=42`,
    ]) {
      assert.ok(build.includes(expected), expected);
    }
    assert.doesNotMatch(build.join(" "), /--memory|--cpu|--pids|--cgroup/);
    assert.ok(!build.includes("--no-cache"));
    const [check] = h.calls("run");
    assert.equal(valueOf(check, "--network"), "none");
    assert.ok(check.includes(`type=image,source=${digestImage},destination=/official`));
    assert.ok(check.includes("type=image,source=built1,destination=/project"));
    const subcommand = check.indexOf("image-check");
    assert.deepEqual(check.slice(subcommand - 2, subcommand + 1),
      [digestImage, "nibfin", "image-check"]);
    const [name] = [...h.store.images.keys()];
    assert.match(name, /^localhost\/nibfin-project-[0-9a-f]{16}:[0-9a-f]{32}$/);
    assert.equal(h.store.images.size, 1);

    const [run] = h.started();
    assert.equal(valueOf(run, "--user"), "1000:1000");
    assert.equal(valueOf(run, "--workdir"), "/workspace");
    assert.equal(valueOf(run, "--entrypoint"), initEntrypoint);
    assert.ok(run.includes("HOME=/home/node"));
    assert.ok(run.includes("built1"));
    assert.ok(!run.includes(digestImage));
    assert.ok(run.includes(`${label("build-started")}=${new Date(now).toISOString()}`));
    const destinations = run.flatMap((arg, at) =>
      run[at - 1] === "--volume" ? [arg.split(":")[1]] : []);
    assert.deepEqual(destinations.sort(), Object.values(jobMounts).sort());
    const log = await h.log(jobId);
    assert.match(log, new RegExp(`Containerfile: blob ${blobOf(file)}`));
    assert.match(log, /STEP 1\/2/);
    assert.match(log, /Project image: \S+ \(built1\), built\n/);
  });

  it("reuses it, rebuilds on a new file or base and removes the older one", async () => {
    const h = await setup();
    await h.run();
    await h.run();
    assert.equal(h.builds().length, 1);
    assert.match(await h.log(jobId), /\(built1\), reused/);
    assert.ok(!h.started()[1].some((a) => a.startsWith(label("build-started"))));

    h.world.containerfile = `${file}RUN true\n`;
    await h.run();
    assert.equal(h.builds().length, 2);
    assert.deepEqual([...h.store.images.values()].map((i) => i.Id), ["built2"]);

    h.store.refused.add("built2");
    h.world.containerfile = file;
    await h.run();
    assert.equal(h.store.images.size, 2);
    assert.match(await h.log(jobId),
      /Kept project image built2: podman refused to remove it/);
  });

  it("rebuilds for a new official digest and for labels that do not match", async () => {
    const h = await setup();
    await h.run();
    const [image] = h.store.images.values();
    image.Config.Labels[label("project-base")] = "sha256:other";
    await h.run();
    assert.equal(h.builds().length, 2);
    const next = `ghcr.io/taco3064/nibfin@sha256:${"e".repeat(64)}`;
    const other = await setup({ settings: { image: next } });
    const names = other.store.images;
    other.world.override = (args) => args.at(-1) === next && args[1] === "inspect" &&
      !args.includes("--format")
      ? ok(JSON.stringify([official()]))
      : imageStore().answer(args);
    await other.run();
    assert.equal(names.size, 0);
    assert.notEqual(valueOf(other.builds()[0], "--tag"),
      valueOf(h.builds()[0], "--tag"));
  });

  it("keeps the older project images when they cannot be listed", async () => {
    const shared = imageStore();
    const h = await setup({}, shared);
    h.world.override = (args) =>
      args[0] === "images" && args.some((a) => a.includes("project-repo="))
        ? { exitCode: 125, stderr: "down\n" }
        : shared.answer(args);
    await h.run();
    assert.match(await h.log(jobId), /Kept older project images: podman images/);
    assert.equal(h.started().length, 1);
  });

  it("takes images that state no variables, directory or labels", async () => {
    const h = await setup();
    const bare = (image: { Config: object }) => {
      image.Config = { Entrypoint: ["docker-entrypoint.sh"] };
    };
    bare(h.store.official);
    h.store.change = (image) => {
      const labels = image.Config.Labels;
      bare(image);
      Object.assign(image, { Labels: labels });
    };
    // Podman may print nothing for an empty list.
    h.world.override = (args) =>
      args[0] === "ps" && !args.includes("--filter") ? ok() : h.answer(args);
    await h.run();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.equal(valueOf(h.started()[0], "--workdir"), "/");
    await h.run();
    assert.equal(h.builds().length, 1);
  });

  it("lets jobs that ask together share one lookup of a cached image", async () => {
    const h = await setup();
    await h.run();
    const log = new JobLog(join(h.dir, "direct.log"), () => now);
    const input = {
      ref: digestImage,
      containerfile: { blob: blobOf(file), text: file },
      settings: h.settings,
      jobDir: h.dir,
      log,
      onWait: () => {},
      onBuild: () => assert.fail("nothing is built"),
    };
    const both = await Promise.all([
      h.images.imageFor(agentJob, input),
      h.images.imageFor(agentJob, input),
    ]);
    log.close();
    assert.deepEqual(both.map((image) => image.built), ["reused", "reused"]);
  });

  it("takes an appended PATH and the other allowed variables", async () => {
    const h = await setup();
    h.store.change = (image) => {
      image.Config.Env = [`${officialEnv[0]}:/opt/cargo/bin`, officialEnv[1],
        "CARGO_HOME=/opt/cargo", "JAVA_HOME=/jdk"];
    };
    await h.run();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.equal(valueOf(h.calls("run")[0], "--project-path"),
      "/usr/local/bin:/usr/bin:/opt/cargo/bin");
  });

  it("leaves the limits out of the build when they are off", async () => {
    const h = await setup({ settings: { limits: { enabled: false } } });
    await h.run(verifyJob);
    for (const args of [h.builds()[0], h.calls("run")[0]]) {
      assert.doesNotMatch(args.join(" "), /--memory|--cpu/);
    }
  });

  const slice = {
    slots: 1, providers: { claude: {} }, cgroupSlice: "nibfin.slice",
    cgroupPath: slicePath,
  };
  const holderName = `nibfin-slice-${jobId}`;
  const holds = (args: readonly string[]) => args[1] === "-d";
  /** The Podman calls that start, build in and clear the slice, in order. */
  const sequence = (h: Awaited<ReturnType<typeof setup>>) =>
    h.podman.calls.flatMap(({ args }) => {
      if (args[0] === "build") {
        return ["build"];
      }
      if (args[0] === "run") {
        return [holds(args) ? "hold" : args[1] === "--rm" ? "check" : "job"];
      }
      return args[0] === "rm" && args.includes(holderName) ? ["remove holder"] : [];
    });

  it("keeps a container in the slice for the whole build", async () => {
    const h = await setup({ settings: slice });
    await h.run();
    assert.deepEqual(sequence(h),
      ["remove holder", "hold", "build", "check", "remove holder", "job"]);
    const [holder, check] = h.calls("run");
    assert.deepEqual(holder, [
      "run", "-d", "--rm", "--name", holderName, "--network", "none",
      "--cgroup-parent", "nibfin.slice", digestImage,
      "node", "-e", `setTimeout(() => {}, ${buildLimitMs})`,
    ]);
    assert.equal(valueOf(h.builds()[0], "--cgroup-parent"),
      `${slicePath}/nibfin-build-${jobId}`);
    assert.equal(valueOf(check, "--cgroup-parent"), "nibfin.slice");
    assert.doesNotMatch([holder, check, h.builds()[0]].flat().join(" "),
      /--memory|--cpu|--pids/);
  });

  it("gives a named connection's build a leaf that carries its name", async () => {
    const connections = [{
      id: "org", kind: "own", worker: "https://org.example", installation: 6, user: 42,
    }];
    const h = await setup({ settings: { ...slice, connections }, connection: "org" });
    await h.run();
    const parent = valueOf(h.builds()[0], "--cgroup-parent");
    assert.ok(parent.startsWith(`${slicePath}/nibfin-build-`));
    assert.ok(parent.endsWith(`-${jobId}`));
    assert.notEqual(parent, `${slicePath}/nibfin-build-${jobId}`);
    assert.doesNotMatch(parent, /nibfin-job-/);
  });

  it("refuses a build parent outside the slice in the fake runtime", () => {
    for (const parent of ["nibfin.slice:nibfin-build:x", "nibfin.slice", slicePath]) {
      const answer = imageStore().answer(["build", "--cgroup-parent", parent]);
      assert.equal(answer?.exitCode, 125, parent);
    }
  });

  it("builds the minimal Containerfile in the slice and runs the stage", async () => {
    const h = await setup({ settings: slice });
    h.world.containerfile = "FROM nibfin\nRUN true\n";
    // The real check, on roots that differ as such a build leaves them with an older
    // Podman: by an empty `/etc/hosts`.
    const roots = await images((root) => write(root, "/etc/hosts", "", 0o700));
    const sink = { write: () => {} };
    h.store.checkExit =
      await runImageCheck(checkArgs(roots), { stdout: sink, stderr: sink });
    await h.run();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.equal(h.builds().length, 1);
    assert.equal(h.store.images.size, 1);
    assert.equal(h.calls("tag").length, 1);
    assert.ok(h.calls("run")
      .some((args) => args[1] === "--rm" && args.includes("image-check")));
    assert.ok(h.started()[0].includes("built1"));
  });

  it("builds the minimal Containerfile without a slice or cgroup parent", async () => {
    const h = await setup();
    h.world.containerfile = "FROM nibfin\nRUN true\n";
    await h.run();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.ok(!h.builds()[0].includes("--cgroup-parent"));
    assert.ok(h.started()[0].includes("built1"));
  });

  it("removes the slice's container after a failed build", async () => {
    const h = await setup({ settings: slice });
    h.store.buildExit = 1;
    await h.run();
    assert.deepEqual(sequence(h),
      ["remove holder", "hold", "build", "remove holder"]);
    assert.deepEqual(h.done, [[jobId, "STAGE_IMAGE_BUILD_FAILED"]]);
  });

  it("logs a slice container it cannot remove and keeps the build", async () => {
    const h = await setup({ settings: slice });
    let removals = 0;
    h.world.override = (args) =>
      args[0] === "rm" && args.includes(holderName) && ++removals > 1
        ? { exitCode: 125, stderr: "busy\n" }
        : h.answer(args);
    await h.run();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.match(await h.log(jobId), /Left over from the build: .*busy/);
  });

  it("builds nothing when the slice's container does not start", async () => {
    const h = await setup({ settings: slice });
    h.world.override = (args) =>
      args[0] === "run" && holds(args) ? { exitCode: 125 } : h.answer(args);
    await h.run();
    assert.deepEqual(h.builds(), []);
    assert.deepEqual(h.done, [[jobId, "STAGE_IMAGE_BUILD_FAILED"]]);
  });

  it("gives the verification build's check the low share in the slice", async () => {
    const h = await setup({ settings: slice });
    await h.run(verifyJob);
    const check = h.calls("run").find((args) => args[1] === "--rm")!;
    assert.equal(valueOf(check, "--cpu-shares"), "2");
    assert.equal(valueOf(h.builds()[0], "--cpu-shares"), "2");
  });

  it("gives a verification stage's build a low CPU share", async () => {
    const h = await setup();
    await h.run(verifyJob);
    assert.equal(valueOf(h.builds()[0], "--cpu-shares"), "2");
    const [run] = h.started();
    assert.equal(valueOf(run, "--user"), "1000:1000");
    assert.equal(valueOf(run, "--entrypoint"), initEntrypoint);
    assert.deepEqual(run.slice(-5),
      ["built1", "nibfin", "verify-run", "--stage", "test"]);
  });

  it("shares no cache and no image name with a hosting connection", async () => {
    const shared = imageStore();
    const own = await setup({}, shared);
    await own.run(verifyJob);
    const hosted = await setup({ connection: "acme" }, shared);
    await hosted.run(verifyJob);
    const [build] = hosted.builds();
    assert.ok(build.includes("--no-cache"));
    assert.ok(build.includes("--layers=false"));
    assert.ok(build.includes(`${label("connection")}=42/acme`));
    assert.equal(shared.store.images.size, 2);
  });

  it("shares the cache and the image with an own connection", async () => {
    const connections = [{
      id: "org", kind: "own", worker: "https://org.example", installation: 6, user: 42,
    }];
    const shared = imageStore();
    const org = await setup(
      { settings: { connections }, connection: "org" }, shared);
    await org.run(verifyJob);
    const [build] = org.builds();
    assert.ok(!build.includes("--no-cache"));
    assert.ok(!build.includes("--layers=false"));
    assert.ok(build.includes(`${label("user")}=42`));
    const own = await setup({}, shared);
    await own.run(verifyJob);
    assert.deepEqual(own.builds(), []);
    assert.equal(shared.store.images.size, 1);
  });

  it("waits for one build per repository and one build per host", async () => {
    const first = await setup();
    const gate = first.gate("podman build");
    first.host.handle(agentJob);
    await gate.entered;
    // The same repository joins the build; another one queues behind it.
    const joiner = { ...agentJob, id: otherJobId, issue: 8, provider: "scripted" };
    first.host.handle(joiner);
    const later = await setup({ images: first.images, dir: first.dir });
    later.world.override = first.world.override;
    const queuedId = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
    later.host.handle({ ...agentJob, id: queuedId, repo: "octo/lib" });
    while (!(await later.log(queuedId).catch(() => "")).includes("build lock")) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Waiting never uses up the queued job's deadline: only the running build's.
    assert.equal(first.timers.pending(), 1);
    first.setNow(now + 20 * 60_000);
    gate.release();
    await first.host.idle();
    await later.host.idle();
    assert.equal(first.builds().length + later.builds().length, 2);
    assert.match(await first.log(otherJobId), /built by another job/);
    assert.match(await later.log(queuedId), /\(1 builds ahead\)/);
    const startedAt = (args: readonly string[]) =>
      args.find((a) => a.startsWith(label("build-started")));
    const joined = first.started().find((a) => a.includes(joiner.provider))!;
    const built = first.started().find((a) => !a.includes(joiner.provider))!;
    assert.equal(startedAt(joined), undefined);
    assert.ok(startedAt(built)!.endsWith(new Date(now).toISOString()));
    assert.ok(startedAt(later.started()[0])!.endsWith(
      new Date(now + 20 * 60_000).toISOString()));
  });
});

describe("Host: a project image that cannot be built", () => {
  const failed = "STAGE_IMAGE_BUILD_FAILED";

  /** The message the job was reported with. */
  const cause = (h: Awaited<ReturnType<typeof setup>>) =>
    h.reports[0][3] as Error & { code: string };

  it("reports the end of the build log and leaves no build container", async () => {
    const h = await setup();
    h.store.external.push("someone-elses");
    h.store.buildExit = 1;
    await h.run();
    assert.deepEqual(h.done, [[jobId, failed]]);
    assert.equal(cause(h).code, failed);
    const [head, ...tail] = cause(h).message.split("\n");
    assert.match(head,
      /Containerfile \(blob \w+\) failed at step build: podman build exit code 1/);
    assert.equal(tail.length, 50);
    assert.equal(tail.at(-1), "Error: no gcc");
    assert.deepEqual(h.store.external, ["someone-elses"]);
    assert.equal(h.started().length, 0);
    assert.equal(h.store.images.size, 0);
  });

  describe("names the step that failed", () => {
    const slice = {
      slots: 1, providers: { claude: {} }, cgroupSlice: "nibfin.slice",
      cgroupPath: slicePath,
    };
    const prefix = "Building the image of .nibfin/Containerfile (blob ";

    /** Runs a job whose Podman answers `fail` with an error; returns its message. */
    const failing = async (
      step: string,
      fail: (args: readonly string[]) => boolean,
      prepare: (h: Awaited<ReturnType<typeof setup>>) => void = () => {},
    ) => {
      const h = await setup({ settings: slice });
      const { answer } = h;
      h.world.override = (args) => fail(args)
        ? { exitCode: 125, stdout: `${step} output\n`, stderr: `${step} broke\n` }
        : answer(args);
      prepare(h);
      await h.run();
      assert.deepEqual(h.done, [[jobId, failed]]);
      assert.equal(cause(h).code, failed);
      const [head, ...tail] = cause(h).message.split("\n");
      assert.ok(head.startsWith(prefix), head);
      assert.match(head, new RegExp(`failed at step ${step}: `));
      return { head, tail: tail.join("\n"), h };
    };

    it("the holder", async () => {
      const { tail } = await failing("holder",
        (args) => args[0] === "run" && args[1] === "-d");
      assert.match(tail, /holder output/);
    });

    it("the build, with no output of the holder", async () => {
      const { tail } = await failing("build", (args) => args[0] === "build");
      assert.match(tail, /build output/);
      assert.doesNotMatch(tail, /holder/);
    });

    it("the comparison", async () => {
      const { tail } = await failing("comparison", () => false, (h) => {
        h.store.change = (image) => {
          image.Config.WorkingDir = "/elsewhere";
        };
      });
      assert.match(tail, /differs|working directory/i);
      assert.doesNotMatch(tail, /STEP 1/);
    });

    it("the image check", async () => {
      const { tail } = await failing("image-check", () => false, (h) => {
        h.store.checkExit = 1;
      });
      assert.match(tail, /the contents differ/);
      assert.doesNotMatch(tail, /STEP 1/);
    });

    it("a preparation call", async () => {
      const { head, tail } = await failing("preparation",
        (args) => args[0] === "image" && args[1] === "rm");
      assert.match(head + tail, /preparation broke/);
    });

    it("a naming call", async () => {
      const { head, tail } = await failing("naming", (args) => args[0] === "tag");
      assert.match(head + tail, /naming broke/);
      assert.doesNotMatch(tail, /STEP 1/);
    });
  });

  it("fails a verification stage, and logs what it cannot remove", async () => {
    const h = await setup();
    h.store.buildExit = 1;
    h.store.stuck = true;
    await h.run(verifyJob);
    assert.deepEqual(h.done, [[otherJobId, failed]]);
    assert.match(String(h.statuses[0][3]), /failed STAGE_IMAGE_BUILD_FAILED/);
    const log = await h.log(otherJobId);
    assert.match(log, /Left over from the build: podman rm --force failed/);
    assert.match(log, /Left over from the build: container build1/);
  });

  for (const [name, job] of [["agent", agentJob], ["verification", verifyJob]] as const) {
    it(`ends a ${name} stage's build after 30 minutes`, async () => {
      const h = await setup();
      const building = new Promise<void>((resolve) => (h.world.onHang = () => {
        h.store.external.push("hung");
        resolve();
      }));
      h.world.hangs = "build";
      h.host.handle(job);
      await building;
      h.timers.advance(buildLimitMs);
      await h.host.idle();
      assert.deepEqual(h.done, [[job.id, failed]]);
      assert.match(await h.log(job.id), /timed out after 30 minutes/);
      assert.deepEqual(h.store.external, []);
      assert.equal(h.started().length, 0);
    });
  }

  it("starts no comparison once the build used up its time", async () => {
    const h = await setup();
    h.store.change = () => h.timers.advance(buildLimitMs);
    await h.run();
    assert.match(cause(h).message, /timed out after 30 minutes/);
    assert.deepEqual(h.calls("run"), []);
  });

  it("takes no further step when the time ends between two", async () => {
    const h = await setup();
    h.world.override = (args) => {
      if (args[1] === "inspect" && args.at(-1)!.includes(":candidate-")) {
        h.timers.advance(buildLimitMs);
      }
      return h.answer(args);
    };
    await h.run();
    assert.match(cause(h).message, /timed out after 30 minutes/);
    assert.deepEqual(h.calls("run"), []);
  });

  it("fails when the image's files differ from the official ones", async () => {
    const h = await setup();
    h.store.checkExit = 1;
    await h.run();
    assert.match(cause(h).message, /nibfin image-check exit code 1\n/);
    assert.match(cause(h).message, /\/opt\/nibfin: the contents differ/);
    assert.equal(h.store.images.size, 0);
    assert.equal(h.calls("tag").length, 0);
  });

  for (const [what, change, message] of [
    ["another variable", (i) => i.Config.Env.push("LD_PRELOAD=/x"), /LD_PRELOAD differs/],
    ["a changed variable", (i) => (i.Config.Env[1] = "NODE_VERSION=1"), /NODE_VERSION/],
    ["a replaced PATH", (i) => (i.Config.Env[0] = "PATH=/x:/usr/local/bin:/usr/bin"),
      /PATH is not the official one/],
    ["a relative directory", (i) => (i.Config.Env[0] += ":bin"), /PATH is not/],
    ["the entrypoint", (i) => (i.Config.Entrypoint = ["sh"]), /the entrypoint differs/],
    ["the working directory", (i) => (i.Config.WorkingDir = "/"), /working directory/],
    ["labels removed", (i) => Object.assign(i, { Config: { ...i.Config, Labels: null } }),
      /labels differ/],
    ["a Nibfin label", (i) => (i.Config.Labels[label("job")] = "x"), /labels differ/],
  ] as Array<[string, (image: Image) => void, RegExp]>) {
    it(`fails on ${what}`, async () => {
      const h = await setup();
      h.store.change = change;
      await h.run();
      assert.deepEqual(h.done, [[jobId, failed]]);
      assert.match(cause(h).message, message);
    });
  }

  it("fails when the official entrypoint is not the expected one", async () => {
    const h = await setup();
    h.store.official.Config.Entrypoint = ["tini"];
    await h.run();
    assert.match(cause(h).message, /official entrypoint is not the expected layout/);
  });

  it("rejects an invalid file before any Podman call but the first", async () => {
    const h = await setup();
    h.world.containerfile = "FROM nibfin\nCOPY a b\n";
    await h.run();
    assert.deepEqual(h.done, [[jobId, "CONFIG_INVALID"]]);
    assert.match(cause(h).message, /line 2: COPY is not allowed/);
    assert.deepEqual(h.calls("pull"), []);
  });
});
