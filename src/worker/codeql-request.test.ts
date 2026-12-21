import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Alert } from "./codeql-alert.ts";
import {
  type AlertContext,
  fileAlerts,
  keepAlert,
  requestTitle,
  withdrawAlert,
} from "./codeql-request.ts";
import { registerRepo, webhook } from "./drive-worker.test.ts";
import { appConfig, fakeWorker, type Reply } from "./fake-worker.test.ts";
import type { GitHubDeps } from "./github.ts";
import { alertPrefix, repoKey } from "./keys.ts";

let logs: Array<Record<string, unknown>> = [];
let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logs = [];
  logMock = mock.method(console, "log", (line: string) => {
    logs.push(JSON.parse(line) as Record<string, unknown>);
  });
});
afterEach(() => logMock.mock.restore());

const codes = () => logs.map(({ code }) => code);
const bot = { type: "Bot" };

interface StoredIssue {
  number: number;
  title: string;
  state: string;
  body: string;
  user: { type: string };
  labels: Array<{ name: string }>;
  assignees: Array<{ login: string }>;
  pull_request?: object;
  comments: Array<{ body: string; user: { type: string } }>;
}

/** A repository's Issues, pull requests of commits and owner, as GitHub keeps them. */
class FakeRepo {
  readonly issues = new Map<number, StoredIssue>();
  readonly pulls = new Map<string, unknown[]>();
  readonly unassignable = new Set<string>();
  owner = { login: "olga", type: "User" };
  /** The requests made, `METHOD path`. */
  readonly calls: string[] = [];
  /** Whether a request fails; `lost` still carries it out. */
  fails: (key: string) => "no" | "lost" | "down" = () => "no";
  /** Drops the labels and Assignees sent with a create. */
  dropsFields = false;
  /** Leaves new Issues out of the lists. */
  hidesNew = false;
  private next = 100;
  private readonly hidden = new Set<number>();

  add(issue: Partial<StoredIssue> = {}): StoredIssue {
    const number = issue.number ?? (this.next += 1);
    const stored: StoredIssue = {
      title: requestTitle, state: "open", body: "", user: bot, labels: [],
      assignees: [], comments: [], ...issue, number,
    };
    this.issues.set(number, stored);
    return stored;
  }

  delivered(commit: string, issue: number, login: string | undefined, day = 1): void {
    this.add({
      number: issue, title: "Done", state: "closed",
      assignees: login === undefined ? [] : [{ login }],
    });
    this.pulls.set(commit, [...(this.pulls.get(commit) ?? []), {
      number: issue + 1,
      merged_at: `2026-12-0${day}T00:00:00Z`,
      head: { ref: `nibfin/issue-${issue}` },
    }]);
  }

  /** The open Issues of the title. */
  requests(): StoredIssue[] {
    return [...this.issues.values()]
      .filter(({ title, state }) => title === requestTitle && state === "open");
  }

  private view({ comments, ...issue }: StoredIssue) {
    return { ...issue, comments: comments.length };
  }

  private answer(method: string, url: URL, body: Record<string, unknown>): Reply {
    if (url.pathname.endsWith("/access_tokens")) {
      const token = { token: "ghs_a", expires_at: "2026-12-21T00:00:00Z" };
      return { status: 201, body: token };
    }
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    const [, kind, id, sub] = path.split("/");
    const page = Number(url.searchParams.get("page") ?? 1);
    const slice = <T>(list: T[]) => list.slice((page - 1) * 100, page * 100);
    if (kind === undefined) {
      return { status: 200, body: { owner: this.owner } };
    }
    if (kind === "commits") {
      const found = this.pulls.get(id);
      return found === undefined ? { status: 422 } : { status: 200, body: found };
    }
    if (kind === "assignees") {
      return { status: this.unassignable.has(id) ? 404 : 204 };
    }
    if (id === undefined && method === "POST") {
      const { title, body: text, labels, assignees } = body as {
        title: string; body: string; labels: string[]; assignees: string[];
      };
      const made = this.add({
        title,
        body: text,
        labels: this.dropsFields ? [] : labels.map((name) => ({ name })),
        assignees: this.dropsFields ? [] : assignees.map((login) => ({ login })),
      });
      if (this.hidesNew) {
        this.hidden.add(made.number);
      }
      return { status: 201, body: this.view(made) };
    }
    if (id === undefined) {
      const label = url.searchParams.get("labels");
      const open = [...this.issues.values()]
        .filter(({ state, number }) => state === "open" && !this.hidden.has(number))
        .filter(({ labels }) =>
          label === null || labels.some(({ name }) => name === label))
        .sort((a, b) => b.number - a.number);
      return { status: 200, body: slice(open).map((each) => this.view(each)) };
    }
    const issue = this.issues.get(Number(id));
    if (issue === undefined) {
      return { status: 404 };
    }
    if (sub === "comments" && method === "POST") {
      issue.comments.push({ body: body.body as string, user: bot });
      return { status: 201, body: {} };
    }
    if (sub === "comments") {
      return { status: 200, body: slice(issue.comments) };
    }
    if (sub === "labels") {
      issue.labels.push(...(body.labels as string[]).map((name) => ({ name })));
    }
    if (sub === "assignees") {
      issue.assignees.push(
        ...(body.assignees as string[]).map((login) => ({ login })));
    }
    return { status: 200, body: this.view(issue) };
  }

  readonly fetch: typeof fetch = (input, init) => {
    const url = new URL(input as string);
    const method = init?.method ?? "GET";
    const key = `${method} ${url.pathname}${url.search}`;
    this.calls.push(key);
    const failure = this.fails(key);
    if (failure === "down") {
      return Promise.resolve(new Response("", { status: 502 }));
    }
    const sent = init?.body === undefined
      ? {}
      : JSON.parse(init.body as string) as Record<string, unknown>;
    const { status, body } = this.answer(method, url, sent) as
      { status: number; body?: unknown };
    if (failure === "lost") {
      return Promise.reject(new TypeError("fetch failed"));
    }
    const text = status === 204 ? null : JSON.stringify(body ?? {});
    return Promise.resolve(new Response(text, { status }));
  };
}

const commit = (digit: string) => digit.repeat(40);

const alert = (number: number, more: Partial<Alert> = {}): Alert => ({
  number,
  url: `https://github.com/acme/app/security/code-scanning/${number}`,
  rule: "js/x",
  severity: "high",
  path: "src/a.ts",
  line: 5,
  commit: commit("a"),
  ...more,
});

async function setup(repo = "acme/app") {
  const w = fakeWorker();
  const github = new FakeRepo();
  const deps: GitHubDeps = { ...w.deps, fetch: github.fetch };
  const context: AlertContext =
    { storage: w.storage, config: appConfig, deps, installation: 42 };
  await w.storage.put(repoKey(repo, 1), { repo, userId: 1, by: "ann", at: 1 });
  const keep = async (...alerts: Alert[]) => {
    for (const each of alerts) {
      await keepAlert(w.storage, repo, each, w.deps.clock.now);
    }
  };
  const waiting = async () =>
    [...(await w.storage.list({ prefix: alertPrefix })).keys()];
  const file = (own = repo) => fileAlerts(context, own);
  return { w, github, context, keep, waiting, file };
}

const markers = (text: string) =>
  [...text.matchAll(/^<!-- nibfin:codeql-(\d+)-/gm)].map(([, number]) => Number(number));

describe("filing CodeQL alerts", () => {
  it("opens one request listing each alert, labelled and assigned", async () => {
    const { github, keep, waiting, file } = await setup();
    github.delivered(commit("a"), 5, "ann");
    await keep(alert(1), alert(2, {
      url: null, rule: "a`b``", severity: null, path: null, line: null,
      commit: null,
    }));
    await file();
    const [issue] = github.requests();
    assert.deepEqual(markers(issue.body), [1, 2]);
    assert.deepEqual(issue.labels, [{ name: "request" }]);
    assert.deepEqual(issue.assignees, [{ login: "ann" }]);
    for (const text of [
      "Alert 1: https://github.com/acme/app/security/code-scanning/1",
      "Rule: `js/x`", "Severity: `high`", "File and line: `src/a.ts`, line 5",
      `Commit: ${commit("a")}`, "Alert 2: link not given", "Rule: ``` a`b`` ```",
      "Severity: not given", "File and line: not given, line not given",
      "Commit: not given",
    ]) {
      assert.ok(issue.body.includes(text), text);
    }
    assert.deepEqual(await waiting(), []);
    assert.ok(github.calls.length <= 25);
  });

  it("opens one request for passes that start together", async () => {
    const { github, keep, file } = await setup();
    await keep(alert(1));
    const first = file();
    await keep(alert(2));
    await Promise.all([first, file(), file()]);
    const [issue, ...rest] = github.requests();
    assert.equal(rest.length, 0);
    const listed = [issue.body, ...issue.comments.map(({ body }) => body)].join("\n");
    assert.deepEqual(markers(listed), [1, 2]);
  });

  it("comments new alerts on the open request and leaves the rest as it is", async () => {
    const { github, keep, waiting, file } = await setup();
    github.add({ labels: [{ name: "request" }], user: { type: "User" } });
    const newest = github.add({
      labels: [{ name: "request" }],
      user: { type: "User" },
      // Only a Bot's text counts, so this marker hides nothing.
      body: `<!-- nibfin:codeql-1-${commit("a")} -->`,
      comments: [
        { body: `<!-- nibfin:codeql-2-${commit("a")} -->`, user: bot },
        { body: `<!-- nibfin:codeql-3-${commit("a")} -->`, user: { type: "User" } },
      ],
    });
    await keep(alert(1), alert(2), alert(3));
    await file();
    assert.equal(newest.comments.length, 3);
    assert.match(newest.comments[2].body, /^New CodeQL alerts:\n/);
    assert.deepEqual(markers(newest.comments[2].body), [1, 3]);
    assert.deepEqual(newest.assignees, []);
    assert.deepEqual(await waiting(), []);
    // A repeated delivery of a listed alert writes nothing.
    await keep(alert(1));
    await file();
    assert.equal(newest.comments.length, 3);
    assert.deepEqual(await waiting(), []);
    // The same alert on another commit is listed again.
    await keep(alert(1, { commit: commit("b") }));
    await file();
    assert.equal(newest.comments.length, 4);
  });

  it("reads the newest 200 comments of a request", async () => {
    const { github, keep, file } = await setup();
    const issue = github.add({ labels: [{ name: "request" }] });
    issue.comments = Array.from({ length: 250 }, (_, i) => ({
      body: i === 50 ? `<!-- nibfin:codeql-1-${commit("a")} -->` : "x",
      user: bot,
    }));
    await keep(alert(1));
    await file();
    assert.equal(issue.comments.length, 250);
    const pages = github.calls.filter((key) => key.includes("/comments?"));
    assert.deepEqual(pages.map((key) => key.split("page=").at(-1)), ["1", "2", "3"]);
  });

  it("takes the Assignee of the Issue merged last among the listed commits", async () => {
    const { github, keep, file } = await setup();
    github.delivered(commit("a"), 5, "ann", 3);
    github.delivered(commit("b"), 7, "bob", 2);
    github.delivered(commit("c"), 9, "cat", 1);
    await keep(alert(1, { commit: commit("c") }), alert(2), alert(3, {
      commit: commit("b"),
    }));
    await file();
    assert.deepEqual(github.requests()[0].assignees, [{ login: "ann" }]);
  });

  it("skips Issues that give no Assignee, down to the owner", async () => {
    const { github, keep, file } = await setup();
    github.delivered(commit("a"), 5, undefined, 4);
    github.delivered(commit("b"), 7, "gone", 3);
    github.delivered(commit("c"), 9, "bob", 2);
    github.issues.get(9)!.pull_request = {};
    github.delivered(commit("d"), 11, "cat", 1);
    github.issues.delete(11);
    github.unassignable.add("gone");
    await keep(...["a", "b", "c", "d"].map((digit, i) =>
      alert(i + 1, { commit: commit(digit) })));
    await file();
    assert.deepEqual(github.requests()[0].assignees, [{ login: "olga" }]);
    assert.ok(github.calls.length <= 25);
  });

  it("leaves an organization's request unassigned and says so", async () => {
    const { github, keep, file } = await setup();
    github.owner = { login: "acme", type: "Organization" };
    await keep(alert(1));
    await file();
    const [issue] = github.requests();
    assert.deepEqual(issue.assignees, []);
    assert.match(issue.body, /a member must assign this request\.$/);
    assert.deepEqual(issue.labels, [{ name: "request" }]);
  });

  it("opens with the alerts of 4 commits and comments the others later", async () => {
    const { github, keep, waiting, file } = await setup();
    const digits = ["1", "2", "3", "4", "5"];
    await keep(...digits.map((digit) => alert(Number(digit), { commit: commit(digit) })));
    await file();
    assert.deepEqual(markers(github.requests()[0].body), [1, 2, 3, 4]);
    assert.equal((await waiting()).length, 1);
    await file();
    assert.deepEqual(markers(github.requests()[0].comments[0].body), [5]);
    assert.deepEqual(await waiting(), []);
  });

  it("keeps what does not fit in one write for the next pass", async () => {
    const { github, keep, waiting, file } = await setup();
    const long = "p".repeat(500);
    await keep(...Array.from({ length: 120 }, (_, i) =>
      alert(i + 1, { path: long, rule: long })));
    await file();
    const [issue] = github.requests();
    assert.ok(issue.body.length < 61_000);
    const left = (await waiting()).length;
    assert.ok(left > 0);
    await file();
    assert.ok(issue.comments[0].body.length < 61_000);
    assert.ok((await waiting()).length < left);
  });

  it("does not file an alert withdrawn before the write", async () => {
    const { w, github, keep, waiting, file } = await setup();
    await keep(alert(1), alert(1, { commit: commit("b") }), alert(2));
    github.fails = (key) => {
      if (key === "GET /repos/acme/app") {
        void withdrawAlert(w.storage, "Acme/App", 1);
      }
      return "no";
    };
    await file();
    assert.deepEqual(markers(github.requests()[0].body), [2]);
    assert.deepEqual(await waiting(), []);
  });

  it("assigns from the listed commits when alerts are withdrawn meanwhile", async () => {
    const { w, github, keep, file } = await setup();
    github.delivered(commit("a"), 5, "ann", 3);
    github.delivered(commit("b"), 7, "bob", 2);
    github.delivered(commit("c"), 9, "cat", 1);
    await keep(alert(1), alert(2, { commit: commit("b") }), alert(3, {
      commit: commit("c"),
    }));
    // Each alert is dismissed while its Issue's Assignee is being checked.
    github.fails = (key) => {
      const number = { ann: 1, bob: 2 }[key.split("/assignees/")[1]];
      if (number !== undefined) {
        void withdrawAlert(w.storage, "acme/app", number);
      }
      return "no";
    };
    await file();
    const [issue] = github.requests();
    assert.deepEqual(markers(issue.body), [3]);
    assert.deepEqual(issue.assignees, [{ login: "cat" }]);
    const reads = github.calls.filter((key) => /\/(commits|assignees)\//.test(key));
    assert.equal(reads.length, 6);
    assert.equal(new Set(reads).size, reads.length);
    assert.ok(github.calls.length <= 25);
  });

  it("writes nothing when every alert was withdrawn meanwhile", async () => {
    const { w, github, keep, file } = await setup();
    const withdrawAt = (part: string) => (key: string) => {
      if (key.includes(part)) {
        void withdrawAlert(w.storage, "acme/app", 1);
      }
      return "no" as const;
    };
    await keep(alert(1));
    github.fails = withdrawAt("GET /repos/acme/app");
    await file();
    assert.equal(github.requests().length, 0);
    const issue = github.add({
      labels: [{ name: "request" }], comments: [{ body: "x", user: bot }],
    });
    await keep(alert(1));
    github.fails = withdrawAt("/comments?");
    await file();
    assert.equal(issue.comments.length, 1);
  });

  it("creates once when the answer of the create is lost", async () => {
    for (const dropsFields of [false, true]) {
      const { github, keep, waiting, file } = await setup();
      github.dropsFields = dropsFields;
      github.fails = (key) => key === "POST /repos/acme/app/issues" ? "lost" : "no";
      await keep(alert(1));
      await file();
      const [issue, ...rest] = github.requests();
      assert.equal(rest.length, 0);
      assert.deepEqual(issue.labels, [{ name: "request" }]);
      assert.deepEqual(issue.assignees, [{ login: "olga" }]);
      assert.deepEqual(issue.comments, []);
      assert.deepEqual(await waiting(), []);
    }
  });

  it("comments on a request someone else opened while the create failed", async () => {
    const { github, keep, file } = await setup();
    let made: StoredIssue | undefined;
    github.fails = (key) => {
      if (key !== "POST /repos/acme/app/issues") {
        return "no";
      }
      made ??= github.add({ labels: [{ name: "request" }] });
      return "down";
    };
    await keep(alert(1));
    await file();
    assert.equal(github.requests().length, 1);
    assert.deepEqual(markers(made!.comments[0].body), [1]);
  });

  it("adds what a created request lost, the label last", async () => {
    const { github, keep, file } = await setup();
    github.dropsFields = true;
    await keep(alert(1));
    await file();
    const [issue] = github.requests();
    assert.deepEqual(issue.labels, [{ name: "request" }]);
    assert.deepEqual(issue.assignees, [{ login: "olga" }]);
    const writes = github.calls.filter((key) => key.startsWith("POST /repos"));
    assert.match(writes.at(-2)!, /assignees$/);
    assert.match(writes.at(-1)!, /labels$/);
  });

  it("completes its own interrupted request on a later pass", async () => {
    const { github, keep, waiting, file } = await setup();
    github.add({ labels: [{ name: "request" }] });
    const ours = github.add({ body: `<!-- nibfin:codeql-1-${commit("a")} -->\n` });
    github.delivered(commit("a"), 5, "ann");
    await keep(alert(1), alert(2));
    await file();
    assert.deepEqual(ours.labels, [{ name: "request" }]);
    assert.deepEqual(ours.assignees, [{ login: "ann" }]);
    assert.deepEqual(markers(ours.comments[0].body), [2]);
    assert.deepEqual(await waiting(), []);
  });

  it("adds only the label to an assigned request, and no Assignee to none", async () => {
    for (const assignees of [[{ login: "bob" }], []]) {
      const { github, keep, file } = await setup();
      github.owner = { login: "acme", type: "Organization" };
      const ours = github.add({
        body: "<!-- nibfin:codeql-1-none -->\n", assignees: [...assignees],
      });
      await keep(alert(1, { commit: null }));
      await file();
      assert.deepEqual(ours.labels, [{ name: "request" }]);
      assert.deepEqual(ours.assignees, assignees);
    }
  });

  it("never takes an unlabelled Issue without its marker", async () => {
    const { github, keep, file } = await setup();
    const plain = github.add();
    const person = github.add({
      body: `<!-- nibfin:codeql-1-${commit("a")} -->`, user: { type: "User" },
    });
    github.add({ labels: [{ name: "request" }], pull_request: {} });
    github.add({ labels: [{ name: "request" }], title: "Other" });
    await keep(alert(1));
    await file();
    assert.deepEqual(plain.comments, []);
    assert.deepEqual(person.comments, []);
    assert.equal(github.issues.size, 5);
  });

  it("finds an old request behind 100 newer Issues and pull requests", async () => {
    const { github, keep, file } = await setup();
    const old = github.add({ number: 1, labels: [{ name: "request" }] });
    for (let number = 2; number <= 150; number += 1) {
      github.add({ number, title: "Other", labels: [{ name: "request" }] });
    }
    await keep(alert(1));
    await file();
    assert.equal(old.comments.length, 1);
    assert.equal(github.requests().length, 1);
  });

  it("remembers the request it filed while lists do not show it", async () => {
    const { github, keep, file } = await setup();
    github.hidesNew = true;
    await keep(alert(1));
    await file();
    await keep(alert(2));
    await file();
    const [issue, ...rest] = github.requests();
    assert.equal(rest.length, 0);
    assert.deepEqual(markers(issue.comments[0].body), [2]);
    // Once it is closed, a new alert opens a new request.
    issue.state = "closed";
    await keep(alert(3));
    await file();
    assert.equal(github.requests().length, 1);
  });

  it("comments once when the answer of the comment is lost", async () => {
    for (const before of [0, 99]) {
      const { github, keep, waiting, file } = await setup();
      const issue = github.add({ labels: [{ name: "request" }] });
      issue.comments = Array.from({ length: before }, () => ({ body: "x", user: bot }));
      github.fails = (key) =>
        key.startsWith("POST") && key.endsWith("/comments") ? "lost" : "no";
      await keep(alert(1));
      await file();
      assert.equal(issue.comments.length, before + 1);
      assert.deepEqual(await waiting(), []);
    }
  });

  it("looks on the next page for a lost comment that others pushed there", async () => {
    const { github, keep, waiting, file } = await setup();
    const issue = github.add({ labels: [{ name: "request" }] });
    issue.comments = Array.from({ length: 99 }, () => ({ body: "x", user: bot }));
    github.fails = (key) => {
      if (!key.startsWith("POST") || !key.endsWith("/comments")) {
        return "no";
      }
      issue.comments.push({ body: "y", user: { type: "User" } });
      return "lost";
    };
    await keep(alert(1));
    await file();
    assert.equal(issue.comments.length, 101);
    assert.deepEqual(await waiting(), []);
  });

  it("keeps the alerts of a failed pass for the next one", async () => {
    const { github, keep, waiting, file } = await setup();
    github.fails = () => "down";
    await keep(alert(1));
    await file();
    assert.equal((await waiting()).length, 1);
    assert.deepEqual(logs.at(-1), {
      code: "ALERTS_NOT_FILED", repo: "acme/app", error: "GITHUB_UNAVAILABLE",
    });
    github.fails = () => "no";
    await file();
    assert.equal(github.requests().length, 1);
  });

  it("stops at its subrequests and keeps the alerts", async () => {
    const { github, keep, waiting, file } = await setup();
    // Every call fails three times, so the pass cannot fit.
    const seen = new Map<string, number>();
    github.fails = (key) => {
      seen.set(key, (seen.get(key) ?? 0) + 1);
      return seen.get(key)! <= 3 ? "down" : "no";
    };
    github.delivered(commit("a"), 5, "ann");
    await keep(alert(1));
    await file();
    assert.equal(github.calls.length, 25);
    assert.equal(logs.at(-1)!.error, "SUBREQUEST_LIMIT");
    assert.equal((await waiting()).length, 1);
  });

  it("names a used up quota and any other failure by a code", async () => {
    const { context, keep } = await setup();
    await keep(alert(1));
    const quota = "Exceeded allowed rows read in Durable Objects free tier.";
    for (const [message, error] of [
      [quota, "CLOUDFLARE_QUOTA_EXCEEDED"], ["secret text", "WORKER_FAILED"],
    ]) {
      const storage = {
        ...context.storage,
        list: () => Promise.reject(new Error(message)),
      };
      await fileAlerts({ ...context, storage });
      assert.deepEqual(logs.at(-1), { code: "ALERTS_NOT_FILED", error });
    }
  });

  it("files the delivery's repository first, else the oldest entry's", async () => {
    const { w, github, keep, waiting, file } = await setup();
    await w.storage.put(repoKey("acme/lib", 1), { repo: "acme/lib" });
    await keep(alert(1));
    w.deps.clock.now += 1;
    await keepAlert(w.storage, "acme/lib", alert(2), w.deps.clock.now);
    await file("Acme/Lib");
    assert.ok(github.calls.some((key) => key.startsWith("GET /repos/acme/lib/")));
    assert.deepEqual(await waiting(), [`alert:acme/app:1:${commit("a")}`]);
    await keepAlert(w.storage, "acme/lib", alert(3), w.deps.clock.now);
    await file("acme/none");
    assert.deepEqual(await waiting(), [`alert:acme/lib:3:${commit("a")}`]);
  });

  it("drops alerts of unregistered repositories and ones a day old", async () => {
    const { w, github, keep, waiting, file } = await setup();
    await keepAlert(w.storage, "acme/gone", alert(1), w.deps.clock.now);
    await keep(alert(2), alert(3));
    w.deps.clock.now += 24 * 60 * 60 * 1000;
    await file();
    assert.deepEqual(await waiting(), []);
    assert.deepEqual(logs, [{ code: "ALERTS_DROPPED", repo: "acme/app", alerts: 2 }]);
    assert.deepEqual(github.calls, []);
  });

  it("keeps the first entry of a repeated delivery", async () => {
    const { w, keep } = await setup();
    await keep(alert(1));
    w.deps.clock.now += 5;
    await keep(alert(1, { rule: "other" }));
    const stored = await w.storage.list<Alert & { at: number }>({ prefix: alertPrefix });
    assert.deepEqual([...stored.values()].map(({ rule, at }) => [rule, at]),
      [["js/x", 1_000_000]]);
  });
});

describe("code scanning webhooks", () => {
  const payload = (action: string, state = "open") => ({
    action,
    ref: "refs/heads/main",
    commit_oid: commit("a"),
    repository: { full_name: "acme/app", default_branch: "main" },
    alert: { number: 1, tool: { name: "CodeQL" }, state },
  });

  async function worker() {
    const w = fakeWorker({
      routes: { "GET /user": { status: 200, body: { id: 100, login: "ann" } } },
    });
    await registerRepo(w);
    const github = new FakeRepo();
    const real = w.deps.fetch;
    w.deps.fetch = (input, init) =>
      /\/repos\/|access_tokens/.test(input as string)
        ? github.fetch(input, init)
        : real(input, init);
    return { w, github };
  }

  it("answer before filing and then open the request", async () => {
    const { w, github } = await worker();
    const answer = await webhook(w, "code_scanning_alert", payload("created"));
    assert.equal(answer.status, 202);
    assert.deepEqual(answer.body, { state: "alert" });
    assert.equal(github.requests().length, 1);
    assert.ok(codes().includes("ALERT_KEPT"));
  });

  it("answer the same when filing fails, and withdraw a dismissed alert", async () => {
    const { w, github } = await worker();
    github.fails = () => "down";
    const answer = await webhook(w, "code_scanning_alert", payload("created"));
    assert.equal(answer.status, 202);
    const ignored = { state: "ignored", code: "ALERT_IGNORED" };
    const closed = await webhook(w, "code_scanning_alert", payload("closed_by_user"));
    assert.deepEqual(closed.body, ignored);
    assert.equal((await w.storage.list({ prefix: alertPrefix })).size, 0);
    const other = await webhook(
      w, "code_scanning_alert", payload("created", "dismissed"));
    assert.deepEqual(other.body, ignored);
    const fixed = await webhook(w, "code_scanning_alert", payload("fixed"));
    assert.deepEqual(fixed.body, { state: "ignored", code: "EVENT_IGNORED" });
  });

  it("drop the waiting alerts of a repository that left the installation", async () => {
    const { w, github } = await worker();
    github.fails = () => "down";
    await webhook(w, "code_scanning_alert", payload("created"));
    await webhook(w, "installation_repositories", {
      action: "removed", repositories_removed: [{ full_name: "acme/app" }],
    });
    assert.equal((await w.storage.list({ prefix: alertPrefix })).size, 0);
  });
});
