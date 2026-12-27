import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { declaredCounts } from "./host-messages.ts";
import {
  decide as decideFor,
  type HostView,
  isLight,
  isStage,
  type Job,
  merged,
  mergeTarget,
  isOfflinePastLimit,
  plan as planFor,
  recordOf,
  requeued,
  subjectKey,
  takenBack,
  type Wake,
} from "./queue.ts";

/** Every host's user, as a registrant of each job's repository. */
const everyone = (jobs: readonly Job[], hosts: readonly HostView[]) =>
  ({
    users: new Map(jobs.map((item) => [item.repo.toLowerCase(),
      new Map(hosts.map(({ userId }) => [userId, undefined]))])),
    named: [],
  });

const decide = (jobs: Job[], hosts: HostView[]) =>
  decideFor(jobs, hosts, everyone(jobs, hosts));
const plan = (jobs: Job[], hosts: HostView[]) =>
  planFor(jobs, hosts, everyone(jobs, hosts));

const laptop = { name: "laptop", userId: 7 };

const wake = (overrides: Partial<Wake> = {}): Wake => ({
  repo: "acme/app",
  subject: { issue: 1 },
  stage: "route",
  writers: [],
  unconditional: true,
  ...overrides,
});

let next = 0;
const job = (overrides: Partial<Job> = {}): Job => {
  next += 1;
  return { ...wake(), id: `job-${next}`, seq: next, queuedAt: 0, ...overrides };
};

const host = (id: string, userId: number, slots: Array<[string, number]> = []) =>
  ({ id, userId, ...declaredCounts(slots, undefined) }) satisfies HostView;

const started = (jobBase: Job, hostId: string, provider?: string): Job => ({
  ...jobBase,
  host: hostId,
  startedAt: 1,
  ...(provider === undefined ? {} : { provider }),
});

describe("queue stages", () => {
  it("knows the stages and which are light", () => {
    assert.equal(isStage("deliver"), true);
    assert.equal(isStage("merge"), false);
    assert.equal(isLight("route"), true);
    assert.equal(isLight("finish"), true);
    assert.equal(isLight("shape"), false);
  });

  it("keys a subject by repository without case, Issue or commit", () => {
    assert.equal(subjectKey(wake({ repo: "Acme/App" })), "acme/app#1");
    assert.equal(subjectKey(wake({ subject: { sha: "abc" } })), "acme/app@abc");
  });
});

describe("queue merging", () => {
  it("merges only into a queued job of the same subject and stage", () => {
    const queued = job();
    const running = started(job({ subject: { issue: 2 } }), "h");
    const shape = job({ stage: "shape", subject: { issue: 3 } });
    const jobs = [running, queued, shape];
    assert.equal(mergeTarget(jobs, wake({ repo: "ACME/app" })), queued);
    assert.equal(mergeTarget(jobs, wake({ subject: { issue: 2 } })), undefined);
    assert.equal(mergeTarget(jobs, wake({ subject: { issue: 3 } })), undefined);
    assert.equal(mergeTarget(jobs, wake({ subject: { sha: "1" } })), undefined);
  });

  it("unions writers, ORs unconditional and keeps the place in line", () => {
    const base = job({ writers: ["ann"], unconditional: false, reason: "a" });
    const result = merged(base, wake({ writers: ["bob", "ann"], unconditional: false }));
    assert.deepEqual(result.writers, ["ann", "bob"]);
    assert.equal(result.unconditional, false);
    assert.equal(result.reason, "a");
    assert.equal(result.seq, base.seq);
    assert.equal(merged(base, wake({ reason: "b" })).reason, "b");
    assert.equal(merged(base, wake()).unconditional, true);
  });

  it("takes the latest known Assignee and keeps it for an unknown one", () => {
    const owner = merged(job(), wake({ assignee: 100 }));
    assert.equal(owner.assignee, 100);
    const unknown = merged(owner, wake());
    assert.equal(unknown.assignee, 100);
    assert.equal(merged(unknown, wake({ assignee: null })).assignee, null);
  });
});

describe("queue plan", () => {
  it("starts nothing without a host and keeps everything queued", () => {
    assert.deepEqual(plan([job(), job({ stage: "shape" })], []), []);
  });

  it("starts the oldest job of a subject only while none of it runs", () => {
    const first = job({ stage: "shape" });
    const later = job();
    const hosts = [host("h", 100)];
    assert.deepEqual(plan([later, first], hosts), []);
    const free = [host("h", 100, [["claude", 1]])];
    assert.deepEqual(plan([later, first], free), [
      { job: first, host: "h", provider: "claude" },
    ]);
    assert.deepEqual(plan([started(first, "h", "claude"), later], free), []);
  });

  it("lets a light job of another subject pass busy agent slots", () => {
    const busy = started(job({ stage: "deliver" }), "h", "claude");
    const waiting = job({ stage: "shape", subject: { issue: 2 } });
    const light = job({ stage: "finish", subject: { issue: 3 } });
    const hosts = [host("h", 100, [["claude", 1]])];
    assert.deepEqual(plan([busy, waiting, light], hosts), [{ job: light, host: "h" }]);
  });

  it("counts slots per provider in the host's declared order", () => {
    const a = job({ stage: "shape", subject: { issue: 1 } });
    const b = job({ stage: "shape", subject: { issue: 2 } });
    const c = job({ stage: "shape", subject: { issue: 3 } });
    const hosts = [host("h", 100, [["codex", 1], ["claude", 1]])];
    assert.deepEqual(plan([a, b, c], hosts), [
      { job: a, host: "h", provider: "codex" },
      { job: b, host: "h", provider: "claude" },
    ]);
  });

  it("gives a job the provider with fewer running jobs, then by order", () => {
    const shared = (jobs: number): HostView => ({
      ...host("h", 100),
      station: { jobs, providers: ["codex", "claude"] },
    });
    const waiting = [1, 2].map((issue) => job({ stage: "shape", subject: { issue } }));
    const providers = (running: Job[], jobs: number) =>
      plan([...running, ...waiting], [shared(jobs)]).map(({ provider }) => provider);
    const busy = (issue: number, provider: string) =>
      started(job({ stage: "deliver", subject: { issue } }), "h", provider);
    assert.deepEqual(providers([], 4), ["codex", "claude"]);
    assert.deepEqual(providers([busy(3, "codex")], 4), ["claude", "codex"]);
    assert.deepEqual(providers([busy(3, "codex"), busy(4, "codex")], 4),
      ["claude", "claude"]);
    // A job of a provider the host no longer declares still counts toward the total.
    assert.deepEqual(providers([busy(3, "scripted")], 2), ["codex"]);
  });

  it("sends a job with a known Assignee only to that user's hosts", () => {
    const theirs = job({ assignee: 7 });
    const anyone = job({ subject: { issue: 2 }, assignee: null });
    const hosts = [host("mine", 100), host("theirs", 7)];
    assert.deepEqual(plan([theirs, anyone], hosts), [
      { job: theirs, host: "theirs" },
      { job: anyone, host: "mine" },
    ]);
    assert.deepEqual(plan([job({ assignee: 8 })], hosts), []);
  });

  it("ignores a started job without a provider when counting slots", () => {
    const light = started(job({ subject: { sha: "abc" } }), "h");
    const shape = job({ stage: "shape", subject: { issue: 9 } });
    const hosts = [host("h", 100, [["claude", 1]])];
    assert.deepEqual(plan([light, shape], hosts), [
      { job: shape, host: "h", provider: "claude" },
    ]);
  });
});

describe("queue decisions", () => {
  const reasons = (jobs: Job[], hosts: HostView[]) =>
    decide(jobs, hosts).map(({ start, waiting }) => (start ? "start" : waiting));

  it("decides every job once, in arrival order", () => {
    const running = started(job({ stage: "shape" }), "h", "claude");
    const behind = job();
    const jobs = [behind, running];
    assert.deepEqual(decide(jobs, [host("h", 100)]), [
      { job: running },
      { job: behind, waiting: "EARLIER_JOB" },
    ]);
  });

  it("puts an earlier job of the subject before any other reason", () => {
    const first = job({ stage: "shape" });
    const later = job({ stage: "deliver" });
    assert.deepEqual(reasons([first, later], []), ["NO_HOST", "EARLIER_JOB"]);
  });

  it("holds a queued job behind a running one that arrived after it", () => {
    const ahead = job({ stage: "shape" });
    const running = started(job(), "h");
    assert.deepEqual(
      reasons([ahead, running], [host("h", 100, [["claude", 1]])]),
      ["EARLIER_JOB", undefined],
    );
  });

  it("marks a started job whose host is not connected", () => {
    const gone = started(job({ stage: "shape" }), "gone", "claude");
    assert.deepEqual(reasons([gone], [host("h", 100)]), ["HOST_OFFLINE"]);
  });

  it("tells a missing eligible host from a full one", () => {
    const full = started(job({ stage: "shape" }), "h", "claude");
    const waiting = job({ stage: "shape", subject: { issue: 2 } });
    const theirs = job({ stage: "shape", subject: { issue: 3 }, assignee: 7 });
    const back = job({ stage: "shape", subject: { issue: 4 }, member: 7 });
    const light = job({ stage: "finish", subject: { issue: 5 } });
    const hosts = [host("h", 100, [["claude", 1]])];
    assert.deepEqual(
      reasons([full, waiting, theirs, back, light], hosts),
      [undefined, "NO_FREE_SLOT", "NO_HOST", "NO_HOST", "start"],
    );
    assert.deepEqual(reasons([waiting], [host("h", 100)]), ["NO_FREE_SLOT"]);
  });

  it("gives a slot to the first job only, as the plan does", () => {
    const a = job({ stage: "shape" });
    const b = job({ stage: "shape", subject: { issue: 2 } });
    const hosts = [host("h", 100, [["claude", 1]])];
    assert.deepEqual(reasons([a, b], hosts), ["start", "NO_FREE_SLOT"]);
    assert.deepEqual(plan([a, b], hosts), [{ job: a, host: "h", provider: "claude" }]);
  });
});

describe("queue requeue and records", () => {
  it("puts a started job back with its place in line", () => {
    const base = job({ stage: "shape" });
    assert.deepEqual(requeued(started(base, "h", "claude")), base);
  });

  it("counts a host as offline past the limit only after it", () => {
    const gone = job({ offlineSince: 5 });
    assert.equal(isOfflinePastLimit(gone, 105, 100), false);
    assert.equal(isOfflinePastLimit(gone, 106, 100), true);
    assert.equal(isOfflinePastLimit(job(), 106, 100), false);
  });

  it("counts the longest offline period, never their sum", () => {
    const twice = job({ away: 70, offlineSince: 100 });
    assert.equal(isOfflinePastLimit(twice, 140, 70), false);
    assert.equal(isOfflinePastLimit(twice, 171, 70), true);
    assert.equal(isOfflinePastLimit(job({ away: 71 }), 0, 70), true);
    assert.equal(requeued(twice).away, undefined);
  });

  it("takes a job back under a new id, for its member, at its place", () => {
    const base = job({ stage: "shape" });
    const gone = { ...started(base, "7:desk", "claude"), offlineSince: 2 };
    const returned = { ...base, id: "new", member: 7 };
    assert.deepEqual(takenBack(gone, "new", 7, [gone]), { job: returned });
    assert.deepEqual(requeued(returned), { ...base, id: "new" });
    const queued = job({ stage: "shape", assignee: 8, reason: "review", writers: ["a"] });
    assert.deepEqual(takenBack(gone, "new", 7, [gone, queued]), {
      job: { ...returned, assignee: 8, reason: "review", writers: ["a"] },
      absorbed: queued,
    });
  });

  it("keeps a taken-back job without an Assignee on its member's hosts", () => {
    const hosts = [host("mine", 100), host("theirs", 7)];
    for (const assignee of [undefined, null]) {
      const back = job({ assignee, member: 7 });
      assert.deepEqual(plan([back], hosts), [{ job: back, host: "theirs" }]);
    }
    const moved = job({ assignee: 100, member: 7 });
    assert.deepEqual(plan([moved], hosts), [{ job: moved, host: "mine" }]);
  });

  it("records a finished job of an Issue or a commit", () => {
    const issueJob = started(job({ subject: { issue: 4 } }), "h");
    assert.deepEqual(recordOf(issueJob, laptop, "done", 9), {
      repo: "acme/app",
      issue: 4,
      stage: "route",
      host: "laptop",
      user: 7,
      startedAt: 1,
      endedAt: 9,
      result: "done",
    });
    const commit = recordOf(job({ subject: { sha: "abc" } }), laptop, "done", 9);
    assert.equal(commit.sha, "abc");
    assert.equal(commit.startedAt, 9);
  });
});

describe("the verify subject", () => {
  const verify: Partial<Job> = { subject: { verify: true }, stage: "verify" };

  it("is light and one per repository", () => {
    assert.equal(isLight("verify"), true);
    assert.equal(subjectKey(wake({ ...verify, repo: "Acme/App" })), "acme/app:verify");
  });

  it("merges repeated wakes and never runs two of one repository", () => {
    const running = started(job(verify), "h");
    const queued = job(verify);
    const other = job({ ...verify, repo: "acme/lib" });
    assert.equal(mergeTarget([running, queued], wake(verify)), queued);
    const starts = plan([running, queued, other], [host("h", 100)]);
    assert.deepEqual(starts.map(({ job: { id }, provider }) => [id, provider]),
      [[other.id, undefined]]);
  });

  it("records only its repository", () => {
    assert.deepEqual(recordOf(job(verify), laptop, "done", 5), {
      repo: "acme/app",
      stage: "verify",
      host: "laptop",
      user: 7,
      startedAt: 5,
      endedAt: 5,
      result: "done",
    });
  });
});

describe("a job of a repository the queue rules know no registration of", () => {
  it("has no host but a code host for a verification stage", () => {
    const nobody = { users: new Map(), named: [] };
    const waiting = decideFor([job()], [host("h", 1, [["claude", 1]])], nobody);
    assert.deepEqual(waiting.map((item) => item.waiting), ["NO_HOST"]);
  });
});
