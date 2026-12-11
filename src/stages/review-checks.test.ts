import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { configFile, fakeToken } from "../github/fake-github.test.ts";
import { branch } from "./fake-delivery.test.ts";
import { commitFile, git } from "./fake-git.test.ts";
import { addPullComment, type ReviewWorld, reviewWorld } from "./fake-review.test.ts";
import { shapeVersion } from "./fake-job.test.ts";
import { outputCollector } from "./review-checks.ts";

const refRoute = "GET /repos/acme/app/git/ref/heads/main";
const settingsRoute = "GET /repos/acme/app/contents/.nibfin/settings.json";
const reviewFix = { stage: "deliver", reason: "review", progressed: true };

/** Commits `file` on the remote's `branch` and, for `main`, tells the fake API. */
function push(w: ReviewWorld, name: string, file: string, text: string): string {
  const { other } = w.fixture;
  git(other, "fetch", "--quiet", "origin");
  git(other, "checkout", "--quiet", "-B", name, `origin/${name}`);
  mkdirSync(join(other, file, ".."), { recursive: true });
  commitFile(other, file, text, `change ${file}`);
  git(other, "push", "--quiet", "origin", name);
  const head = w.fixture.remoteHead(name)!;
  if (name === "main") {
    w.baseSha = head;
  } else {
    w.head = head;
    w.pull.sha = head;
  }
  return head;
}

/**
 * A review world under after-merge verification whose base declares `settings`; the
 * reviewer is the scripted one, which finds the head clean.
 */
async function checksWorld(settings: object): Promise<ReviewWorld> {
  const w = await reviewWorld();
  w.context = { ...w.context, provider: "scripted" };
  w.baseSha = w.fixture.remoteHead("main")!;
  const text = JSON.stringify(settings);
  w.issues.github.routes.set(settingsRoute, configFile(text));
  return w;
}

/** A command that records each of its runs outside the checkout. */
const counted = "echo run >> ../runs";

function runCount(w: ReviewWorld): number {
  const file = join(w.fixture.root, "runs");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
}

/** Fails once the head's `widget.txt` and the base's `gadget.txt` are together. */
const combined =
  "if [ -f widget.txt ] && [ -f gadget.txt ]; then echo too many parts; exit 3; fi";

function comments(w: ReviewWorld): string[] {
  return (w.pullComments.get(7) ?? []).map((comment) => comment.body);
}

function rechecked(w: ReviewWorld): boolean {
  return w.git.calls.some((call) => call.args.includes("rebase"));
}

/** Runs `act` when the recheck installs the tools, which is before the commands. */
function duringRecheck(w: ReviewWorld, act: () => void) {
  const { prepareTools } = w.reviewDeps;
  let calls = 0;
  w.reviewDeps.prepareTools = (tools, options) => {
    // The first call prepares the reviewer's Job.
    calls += 1;
    if (calls > 1) {
      act();
    }
    return prepareTools(tools, options);
  };
}

describe("the pre-merge recheck", () => {
  it("merges when the declared commands pass on the rebased head", async () => {
    const w = await checksWorld({ checks: [counted, "test -f gadget.txt", "env"] });
    push(w, "main", "gadget.txt", "gadget\n");
    assert.equal(await w.review(), 0);
    assert.deepEqual(
      w.mergeRequests.map((request) => request.body),
      [{ sha: w.head, merge_method: "rebase" }],
    );
    assert.equal(runCount(w), 1);
    assert.deepEqual(comments(w), []);
    // The rebase stays local, and nothing the commands see holds a token.
    assert.equal(w.fixture.remoteHead(branch), w.head);
    assert.ok(w.agent.logs.every((line) => !/^(NIBFIN|GITHUB|GH)_/.test(line)));
    const left = readdirSync(w.fixture.root).filter((name) =>
      name.startsWith("nibfin-recheck-"),
    );
    assert.deepEqual(left, []);
  });

  it("sends a head that only fails combined back with the output", async () => {
    const w = await checksWorld({ checks: [counted, combined, "true"] });
    const base = push(w, "main", "gadget.txt", "gadget\n");
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.mergeRequests, []);
    assert.deepEqual(w.next(), reviewFix);
    assert.equal(runCount(w), 2);
    const [body] = comments(w);
    assert.match(body, new RegExp(`Reviewed head: ${w.head}\n`));
    assert.ok(body.includes(`fail on ${w.head} rebased onto \`main\` (${base})`));
    assert.ok(body.includes(combined));
    assert.match(body, /Exit code 3:\n\n```text\ntoo many parts\n```/);
    assert.ok(body.includes(`Every check passes on ${base} alone.`));
    assert.match(body, /Rebase the branch onto `refs\/remotes\/origin\/main`/);
    assert.doesNotMatch(body, /```sh\ntrue/);
  });

  it("merges when the same command also fails on the base alone", async () => {
    const w = await checksWorld({ checks: ["echo broken; exit 1"] });
    assert.equal(await w.review(), 0);
    assert.equal(w.mergeRequests.length, 1);
    assert.equal(w.agent.logs.filter((line) => line === "broken").length, 2);
    assert.ok(w.agent.logs.some((line) => /also fail on `main` alone/.test(line)));
    assert.deepEqual(comments(w), []);
  });

  it("sends back a failure the base does not share, listing both runs", async () => {
    const w = await checksWorld({ checks: ["test -f widget.txt && exit 1; exit 0",
      "echo old; exit 1"] });
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.mergeRequests, []);
    assert.match(comments(w)[0], /\(no output\)/);
    assert.match(comments(w)[0], /Failing on [0-9a-f]{40} alone:[^]*old/);
  });

  it("redacts the token and keeps only the end of long output", async () => {
    const long = "head -c 20000 /dev/zero | tr '\\0' x; printf '\\nend '; " +
      "cat ../secret; test ! -f widget.txt";
    const w = await checksWorld({ checks: [long] });
    writeFileSync(join(w.fixture.root, "secret"), fakeToken);
    assert.equal(await w.review(), 0);
    const [body] = comments(w);
    assert.match(body, /x\nend \*\*\*/);
    assert.ok(!body.includes(fakeToken));
    assert.ok(body.length < 6000);
    assert.ok(w.agent.logs.every((line) => !line.includes(fakeToken)));
  });

  it("rechecks once against a base that moved, and no more", async () => {
    // The command leaves the checkout dirty, which must not stop the second recheck.
    const w = await checksWorld({ checks: [counted, "echo x >> README.md"] });
    let moves = 0;
    w.issues.github.routes.set(refRoute, () => {
      moves += 1;
      const sha = push(w, "main", `moved-${moves}.txt`, "moved\n");
      return { data: { ref: "refs/heads/main", object: { sha } } };
    });
    assert.equal(await w.review(), 0);
    assert.equal(runCount(w), 2);
    assert.equal(w.mergeRequests.length, 1);
  });

  it("sends back a base that moved into a failure", async () => {
    const w = await checksWorld({ checks: [combined] });
    w.issues.github.routes.set(refRoute, () => {
      const sha = push(w, "main", "gadget.txt", `${w.agent.logs.length}\n`);
      return { data: { ref: "refs/heads/main", object: { sha } } };
    });
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.mergeRequests, []);
    assert.deepEqual(w.next(), reviewFix);
  });

  it("sends a head that does not rebase down the conflict path", async () => {
    const w = await checksWorld({ checks: [counted] });
    push(w, "main", "widget.txt", "another widget\n");
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.mergeRequests, []);
    assert.deepEqual(w.next(), reviewFix);
    assert.equal(runCount(w), 0);
    assert.match(comments(w)[0], /Rebase onto `main` and resolve conflicts: a local/);
    assert.match(comments(w)[0], /CONFLICT/);
    assert.equal(git(w.fixture.workspace, "status", "--porcelain"), "");
  });

  it("does not merge a pull request paused during the checks", async () => {
    const w = await checksWorld({ checks: [counted] });
    duringRecheck(w, () => w.issues.main.labels.push("pause"));
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.mergeRequests, []);
    assert.deepEqual(comments(w), []);
  });

  it("rebases a pull request GitHub finds conflicting after the checks", async () => {
    const w = await checksWorld({ checks: [counted] });
    duringRecheck(w, () => (w.mergeableState = "dirty"));
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.mergeRequests, []);
    assert.match(comments(w)[0], /mergeable_state: dirty/);
  });

  it("merges without a fetch or command when no checks are declared", async () => {
    const w = await checksWorld({ tools: {} });
    assert.equal(await w.review(), 0);
    assert.equal(w.mergeRequests.length, 1);
    assert.equal(rechecked(w), false);
  });

  it("merges when the checks left the base before the fetch", async () => {
    const w = await checksWorld({});
    const { routes } = w.issues.github;
    // Only the branch still shows `checks`; the commit fetched has none.
    const get = routes.get.bind(routes);
    routes.get = (key) =>
      key === settingsRoute
        ? (request) =>
            configFile(
              request.query.get("ref") === "main" ? '{"checks":["a"]}' : "{}",
            )
        : get(key);
    assert.equal(await w.review(), 0);
    assert.equal(w.mergeRequests.length, 1);
    assert.equal(rechecked(w), false);
  });

  it("leaves the traditional mode alone", async () => {
    const w = await checksWorld({ waitForCi: true, checks: ["false"] });
    assert.equal(await w.review(), 0);
    assert.equal(w.mergeRequests.length, 1);
    assert.equal(rechecked(w), false);
  });

  it("uses a Go repository's own commands and the base's tools", async () => {
    const w = await checksWorld({
      tools: { go: "1.24" },
      checks: ["go vet ./..."],
    });
    // A stand-in `go` in the tool directory: `vet` rejects a name declared twice.
    const bin = join(w.fixture.root, "go-bin");
    mkdirSync(bin);
    const script = "#!/bin/sh\n" +
      "dup=$(cat *.go 2>/dev/null | grep '^func ' | sort | uniq -d)\n" +
      '[ -z "$dup" ] || { echo "redeclared: $dup"; exit 1; }\n';
    writeFileSync(join(bin, "go"), script);
    chmodSync(join(bin, "go"), 0o755);
    const prepared: unknown[] = [];
    w.reviewDeps.prepareTools = (tools) => {
      prepared.push(tools);
      return Promise.resolve([bin]);
    };
    push(w, branch, "widget.go", "func Widget() {}\n");
    push(w, "main", "gadget.go", "func Widget() {}\n");
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.mergeRequests, []);
    assert.match(comments(w)[0], /redeclared: func Widget/);
    assert.deepEqual(prepared.at(-1), { go: "1.24" });
  });

  /** A passed review of the head recorded on the pull request. */
  function passedReview(w: ReviewWorld) {
    const body =
      `<!-- nibfin:approval-wait -->\nReviewed head: ${w.head}\n` +
      `Reviewed Shape: ${shapeVersion(w.issues)}\n\nThe Shape review passed.`;
    addPullComment(w, 7, body);
  }

  it("runs in a Review Job that merges a recorded review", async () => {
    const w = await checksWorld({ checks: [counted] });
    passedReview(w);
    assert.equal(await w.review(), 0);
    assert.equal(runCount(w), 1);
    assert.equal(w.mergeRequests.length, 1);
  });

  it("makes a finish Job ask for the review stage", async () => {
    const w = await checksWorld({ checks: [counted] });
    passedReview(w);
    assert.equal(await w.finish(), 0);
    assert.deepEqual(w.next(), { stage: "review", reason: null, progressed: false });
    assert.deepEqual(w.mergeRequests, []);
    assert.equal(runCount(w), 0);
  });

  it("lets a finish Job merge when no checks are declared", async () => {
    const w = await checksWorld({});
    passedReview(w);
    assert.equal(await w.finish(), 0);
    assert.equal(w.mergeRequests.length, 1);
  });

  it("tells the reviewer which commands the stage runs", async () => {
    for (const [checks, pattern] of [
      [["ruff check ."], /runs these declared `checks`[^]*```sh\nruff check \.\n```/],
      [undefined, /declares no `checks`[^]*no pre-merge recheck runs/],
    ] as const) {
      const w = await reviewWorld({
        config: { tools: {}, skills: {}, models: {}, checks: checks && [...checks] },
        steps: [
          (options) => {
            assert.match(options.prompt, pattern);
            const value = { outcome: "blocked", reason: "stop here" };
            return JSON.stringify({ reviewedHead: w.head, ...value });
          },
        ],
      });
      w.issues.github.routes.set(settingsRoute, configFile("{}"));
      await assert.rejects(w.review());
      assert.equal(w.agent.runs.length, 1);
    }
  });
});

describe("outputCollector", () => {
  it("cuts a long unended line, keeping its end for later redaction", () => {
    const logged: string[] = [];
    const output = outputCollector(
      (text) => text.replaceAll("secret", "***"),
      (line) => logged.push(line),
    );
    const sink = output.sink();
    sink.write(Buffer.from("a".repeat(8000)));
    assert.deepEqual(logged, []);
    // Past twice the limit the head is logged and the last 4000 characters wait.
    sink.write(Buffer.from(`${"b".repeat(3997)}sec`));
    assert.deepEqual(logged, ["a".repeat(8000)]);
    sink.write(Buffer.from("ret"));
    const rest = `${"b".repeat(3997)}***`;
    // The kept output is the last 4000 characters, the final newline included.
    assert.equal(output.end(), rest.slice(1));
    assert.deepEqual(logged, ["a".repeat(8000), rest]);
  });
});
