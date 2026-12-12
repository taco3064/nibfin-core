import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captureSink } from "../agent/fake-cli.test.ts";
import { digestImage, fakePodman, jobId, type PodmanReply } from "./fixtures.test.ts";
import { containerName, Podman, repositoryOf } from "./podman.ts";

const ok = (stdout = ""): PodmanReply => ({ exitCode: 0, stdout });

describe("Podman", () => {
  it("runs with only the allowlisted environment and CONTAINER_HOST", async () => {
    const fake = fakePodman(() => ok("x"));
    const podman = new Podman(fake.run, {
      PATH: "/bin", CONTAINER_HOST: "unix:///run/podman.sock", SECRET: "s",
    });
    assert.deepEqual(podman.env,
      { PATH: "/bin", CONTAINER_HOST: "unix:///run/podman.sock" });
    assert.equal(podman.runner, fake.run);
    const out = await podman.capture(["ps"], { extra: { A: "1" } });
    assert.deepEqual(out, { exitCode: 0, stdout: "x", stderr: "" });
    assert.deepEqual(fake.calls[0].env, { ...podman.env, A: "1" });
    assert.deepEqual(new Podman(fake.run, { PATH: "/bin" }).env, { PATH: "/bin" });
  });

  it("reads a container's state", async () => {
    const replies: Record<string, PodmanReply> = {
      a: ok(), b: ok(), c: { exitCode: 1 }, d: { exitCode: 125, stderr: "boom\n" },
    };
    const fake = fakePodman((args) => {
      const name = args.at(-1)!;
      if (args[1] === "exists") {
        return replies[name];
      }
      return ok(name === "a" ? "true 0\n" : "false 3\n");
    });
    const podman = new Podman(fake.run, {});
    assert.deepEqual(await podman.state("a"), { running: true, exitCode: 0 });
    assert.deepEqual(await podman.state("b"), { running: false, exitCode: 3 });
    assert.equal(await podman.state("c"), undefined);
    assert.equal(containerName(jobId, { user: 42 }), `nibfin-job-${jobId}`);
    await assert.rejects(podman.state("d"),
      /HOST_PODMAN_FAILED|podman container exists failed: exit code 125: boom/);
  });

  it("follows logs, waits, removes and starts containers", async () => {
    const fake = fakePodman((args) => {
      switch (args[0]) {
        case "logs":
          return args[2] === "gone"
            ? { exitCode: 125, stderr: "no such\n" }
            : { exitCode: 0, stdout: "line\n", stderr: "err\n" };
        case "wait":
          return ok(args[1] === "odd" ? "x\n" : "2\n");
        case "rm":
          return ok();
        default:
          return args.includes("bad")
            ? { exitCode: 125, stderr: "Error: no space\n" }
            : ok("id\n");
      }
    });
    const podman = new Podman(fake.run, {});
    const sink = captureSink();
    await podman.follow("c", sink);
    await podman.follow("gone", sink);
    assert.equal(sink.text(),
      "line\nerr\nno such\npodman logs ended with exit code 125\n");
    assert.equal(await podman.wait("c"), 2);
    await assert.rejects(podman.wait("odd"), /gave no exit code/);
    await podman.remove("c");
    assert.deepEqual(fake.calls.at(-1)!.args, ["rm", "--force", "--ignore", "c"]);
    const stderr = captureSink();
    await podman.start(["good"], { T: "v" }, stderr);
    assert.deepEqual(fake.calls.at(-1)!.args, ["run", "--detach", "good"]);
    assert.equal(fake.calls.at(-1)!.env.T, "v");
    await assert.rejects(podman.start(["bad"], {}, stderr), (error: Error) =>
      (error as { code?: string }).code === "HOST_CONTAINER_START_FAILED" &&
      /exit code 125: Error: no space/.test(error.message));
    assert.equal(stderr.text(), "Error: no space\n");
  });

  it("resolves a tag to its digest and keeps a digest", async () => {
    const fake = fakePodman(() => ok("sha256:abc\n"));
    const podman = new Podman(fake.run, {});
    assert.equal(await podman.resolveImage(digestImage), digestImage);
    assert.equal(await podman.resolveImage("localhost:5000/nibfin:main"),
      "localhost:5000/nibfin@sha256:abc");
    assert.deepEqual(fake.calls[0].args,
      ["image", "inspect", "--format", "{{.Digest}}", "localhost:5000/nibfin:main"]);
  });

  it("removes the repository's other images, keeping what podman refuses", async () => {
    const fake = fakePodman((args) => {
      if (args[0] === "image" && args[1] === "inspect") {
        return ok("sha256:aaa111\n");
      }
      if (args[0] === "images" && args.includes("json")) {
        const label = "io.github.taco3064.nibfin.project-base";
        const current = digestImage.split("@")[1];
        return ok(JSON.stringify([
          { Id: "old1", Labels: { [label]: "sha256:old" } },
          { Id: "old1", Labels: { [label]: "sha256:old" } },
          { Id: "busy", Labels: { [label]: "sha256:old" } },
          { Id: "new1", Labels: { [label]: current } },
        ]));
      }
      if (args[0] === "images") {
        return ok([
          "aaa1 ghcr.io/taco3064/nibfin",
          "bbb2 ghcr.io/taco3064/nibfin",
          "ccc3 ghcr.io/taco3064/nibfin",
          "ddd4 docker.io/library/node",
          "",
        ].join("\n"));
      }
      if (args[1] === "rm") {
        return ["ccc3", "busy"].includes(args[2]) ? { exitCode: 2 } : ok();
      }
      return ok();
    });
    const lines: string[] = [];
    await new Podman(fake.run, {}).pruneOthers(digestImage, (line) => lines.push(line));
    // Project images of another base go first, as they keep the old image in use.
    assert.deepEqual(fake.calls.map((c) => c.args.join(" ")).slice(1, 3),
      ["image rm old1", "image rm busy"]);
    assert.deepEqual(fake.calls.map((c) => c.args.join(" ")).slice(5), [
      "image rm bbb2",
      "image rm ccc3",
      "image prune --force",
    ]);
    assert.deepEqual(lines, [
      "Kept image busy: podman refused to remove it",
      "Kept image ccc3: podman refused to remove it",
    ]);
    const failing = fakePodman(() => ({ exitCode: 125, stderr: "down\n" }));
    const failed = new Podman(failing.run, {});
    await failed.pruneOthers(digestImage, (line) => lines.push(line));
    assert.match(lines[2], /^Kept older images: podman images --filter failed/);
    const empty = fakePodman(() => ok());
    await new Podman(empty.run, {}).pruneOthers(digestImage, () => assert.fail());
  });

  it("counts a job that built its image from the build's start", async () => {
    const label = "io.github.taco3064.nibfin.build-started";
    const started = "2026-11-30T12:00:00.000Z";
    const built = "2026-11-30T11:00:00.000Z";
    let state: object = { StartedAt: started };
    const fake = fakePodman(() => ok(JSON.stringify(
      [{ State: state, Config: { Labels: { [label]: built } } }])));
    const podman = new Podman(fake.run, {});
    assert.equal((await podman.ran("c"))!.startedAt, Date.parse(built));
    state = {};
    assert.equal((await podman.ran("c"))!.startedAt, Date.parse(built));
  });

  it("rebuilds the jobs of exited containers from their labels", async () => {
    const label = (name: string) => `io.github.taco3064.nibfin.${name}`;
    const list = [
      { Labels: {
        [label("job")]: jobId, [label("repo")]: "o/r", [label("issue")]: "4",
        [label("stage")]: "deliver", [label("provider")]: "claude",
      } },
      { Labels: {
        [label("job")]: jobId, [label("repo")]: "o/r", [label("sha")]: "a".repeat(40),
        [label("stage")]: "route",
      } },
      { Labels: { [label("job")]: "nope" } },
      { Labels: null },
    ];
    let answer = JSON.stringify(list);
    const fake = fakePodman(() => ok(answer));
    const podman = new Podman(fake.run, {});
    const jobs = await podman.startedJobs({ user: 42 });
    assert.deepEqual(fake.calls[0].args, [
      "ps", "--all", "--filter", "label=io.github.taco3064.nibfin.user=42",
      "--filter", "status=exited", "--filter", "status=running", "--format", "json",
    ]);
    assert.deepEqual(jobs, [
      { id: jobId, repo: "o/r", issue: 4, stage: "deliver", provider: "claude",
        writers: [], unconditional: false },
      { id: jobId, repo: "o/r", sha: "a".repeat(40), stage: "route",
        writers: [], unconditional: false },
    ]);
    answer = "";
    assert.deepEqual(await podman.startedJobs({ user: 42 }), []);
    answer = "[1]";
    assert.deepEqual(await podman.startedJobs({ user: 42 }), []);
  });

  it("selects a named instance's containers by its own label alone", async () => {
    const fake = fakePodman(() => ok("[]"));
    await new Podman(fake.run, {}).startedJobs({ user: 42, instance: "e2e" });
    assert.deepEqual(fake.calls[0].args, [
      "ps", "--all", "--filter", "label=io.github.taco3064.nibfin.instance=42.e2e",
      "--filter", "status=exited", "--filter", "status=running", "--format", "json",
    ]);
  });
});

describe("repositoryOf", () => {
  it("drops the tag and the digest", () => {
    assert.equal(repositoryOf(digestImage), "ghcr.io/taco3064/nibfin");
    assert.equal(repositoryOf("ghcr.io/taco3064/nibfin:main"), "ghcr.io/taco3064/nibfin");
    assert.equal(repositoryOf("localhost:5000/nibfin"), "localhost:5000/nibfin");
  });
});
