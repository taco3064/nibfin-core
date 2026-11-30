import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PodmanRequest } from "../action/pull-image.ts";
import { captureSink } from "../agent/fake-cli.test.ts";
import { digestImage, jobId } from "./fixtures.test.ts";
import { containerName, Podman, repositoryOf } from "./podman.ts";

/** One podman call's answer: its output and exit code, chosen by its arguments. */
export interface PodmanReply {
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
}

/** A fake podman: `answer` picks each call's reply; every call is recorded. */
export function fakePodman(answer: (args: readonly string[]) => PodmanReply) {
  const calls: PodmanRequest[] = [];
  const run = async (request: PodmanRequest) => {
    calls.push(request);
    await Promise.resolve();
    const reply = answer(request.args);
    request.stdout.write(reply.stdout ?? "");
    request.stderr.write(reply.stderr ?? "");
    return { exitCode: reply.exitCode, signal: null };
  };
  return { run, calls };
}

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
    assert.equal(containerName(jobId), `nibfin-job-${jobId}`);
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
        return args[2] === "ccc3" ? { exitCode: 2 } : ok();
      }
      return ok();
    });
    const lines: string[] = [];
    await new Podman(fake.run, {}).pruneOthers(digestImage, (line) => lines.push(line));
    assert.deepEqual(fake.calls.map((c) => c.args.join(" ")).slice(2), [
      "image rm bbb2",
      "image rm ccc3",
      "image prune --force",
    ]);
    assert.deepEqual(lines, ["Kept image ccc3: podman refused to remove it"]);
    const failing = fakePodman(() => ({ exitCode: 125, stderr: "down\n" }));
    const failed = new Podman(failing.run, {});
    await failed.pruneOthers(digestImage, (line) => lines.push(line));
    assert.match(lines[1], /^Kept older images: podman image inspect failed/);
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
    const jobs = await podman.exitedJobs(42);
    assert.deepEqual(fake.calls[0].args, [
      "ps", "--all", "--filter", "label=io.github.taco3064.nibfin.user=42",
      "--filter", "status=exited", "--format", "json",
    ]);
    assert.deepEqual(jobs, [
      { id: jobId, repo: "o/r", issue: 4, stage: "deliver", provider: "claude",
        writers: [], unconditional: false },
      { id: jobId, repo: "o/r", sha: "a".repeat(40), stage: "route",
        writers: [], unconditional: false },
    ]);
    answer = "";
    assert.deepEqual(await podman.exitedJobs(42), []);
    answer = "[1]";
    assert.deepEqual(await podman.exitedJobs(42), []);
  });
});

describe("repositoryOf", () => {
  it("drops the tag and the digest", () => {
    assert.equal(repositoryOf(digestImage), "ghcr.io/taco3064/nibfin");
    assert.equal(repositoryOf("ghcr.io/taco3064/nibfin:main"), "ghcr.io/taco3064/nibfin");
    assert.equal(repositoryOf("localhost:5000/nibfin"), "localhost:5000/nibfin");
  });
});
