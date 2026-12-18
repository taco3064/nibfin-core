// A fake GitHub holding what the verification line reads and writes: commits, commit
// statuses, workflow runs, merged pull requests and Issues. It holds no tests.
import {
  configFile,
  failure,
  fakeActor,
  fakeGitHub,
  type FakeRequest,
  type FakeResponse,
  type Handler,
  paged,
} from "../github/fake-github.test.ts";

export const commit = (letter: string) => letter.repeat(40);

export interface FakeStatus {
  id: number;
  state: string;
  context: string;
  description: string;
  target_url: string | null;
  created_at: string;
  creator: { id: number } | null;
}

export interface FakeRun {
  id: number;
  file: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  created_at: string;
  html_url: string;
  run_attempt: number;
}

export interface FakeIssueItem {
  number: number;
  state: string;
  title: string;
  body: string;
  user: { id: number };
  labels: Array<{ name: string }>;
  assignees: Array<{ id: number; login: string }>;
  html_url: string;
  repository_url: string;
  comments: Array<{ id: number; user: { id: number }; body: string; html_url: string }>;
}

export const line = (stages: readonly string[] = ["test"]) =>
  JSON.stringify({
    verify: Object.fromEntries(
      stages.map((stage) => [stage, { workflow: `${stage}.yml` }]),
    ),
  });

const base = "/repos/acme/app";

export function fakeLine(config = line()) {
  // GitHub's clock starts now, so that a pass finds no stage past its limit unless a
  // test moves the pass's own time on.
  let clock = Date.now();
  const tick = () => new Date((clock += 1000)).toISOString();
  const world = {
    /** Newest first; the first one is the default branch head. */
    commits: [commit("c"), commit("b"), commit("a")],
    statuses: new Map<string, FakeStatus[]>(),
    runs: [] as FakeRun[],
    issues: [] as FakeIssueItem[],
    pulls: [] as Array<{
      number: number;
      ref: string;
      mergeSha: string;
      mergedAt?: string;
    }>,
    owner: { login: "acme", type: "User" },
    dispatched: [] as string[],
    /** The ids of the runs whose cancel GitHub accepted. */
    cancelled: [] as number[],
    /** What the next dispatches answer instead of starting a run. */
    dispatchAnswer: undefined as FakeResponse | undefined,
    /** Whether a dispatch answer carries the run id. */
    answersRunId: true,
  };
  const github = fakeGitHub();
  const { routes } = github;
  const route = (key: string, handler: Handler) => routes.set(key, handler);
  const body = <T>(request: FakeRequest) => request.body as T;

  let nextId = 100;
  const addStatus = (
    sha: string,
    status: Partial<FakeStatus> & { state: string; description: string },
  ): FakeStatus => {
    const added = {
      id: (nextId += 1),
      context: "Nibfin · verify",
      target_url: null,
      created_at: tick(),
      creator: { id: fakeActor.id },
      ...status,
    };
    world.statuses.set(sha, [added, ...world.statuses.get(sha) ?? []]);
    return added;
  };

  const addRun = (file: string, sha = world.commits[0]): FakeRun => {
    const id = (nextId += 1);
    const run = {
      id,
      file,
      status: "in_progress",
      conclusion: null,
      head_sha: sha,
      created_at: tick(),
      html_url: `https://github.com/acme/app/actions/runs/${id}`,
      run_attempt: 1,
    };
    world.runs.push(run);
    route(`GET ${base}/actions/runs/${id}`, () => ({ data: run }));
    route(`POST ${base}/actions/runs/${id}/cancel`, () => {
      world.cancelled.push(id);
      Object.assign(run, { status: "completed", conclusion: "cancelled" });
      return { status: 202, data: {} };
    });
    const again = () => {
      Object.assign(run, {
        status: "in_progress", conclusion: null, run_attempt: run.run_attempt + 1,
      });
      return { status: 201, data: {} };
    };
    route(`POST ${base}/actions/runs/${id}/rerun-failed-jobs`, again);
    route(`POST ${base}/actions/runs/${id}/rerun`, again);
    return run;
  };

  const addIssue = (issue: Partial<FakeIssueItem> = {}): FakeIssueItem => {
    const number = issue.number ?? (nextId += 1);
    const added: FakeIssueItem = {
      number,
      state: "open",
      title: "An Issue",
      body: "",
      user: { id: fakeActor.id },
      labels: [],
      assignees: [],
      html_url: `https://github.com/acme/app/issues/${number}`,
      repository_url: "https://api.github.com/repos/acme/app",
      comments: [],
      ...issue,
    };
    world.issues.push(added);
    const path = `${base}/issues/${number}`;
    route(`GET ${path}`, () => ({ data: added }));
    route(`GET ${path}/comments`, (request) => paged(added.comments)(request));
    route(`POST ${path}/comments`, (request) => {
      const id = (nextId += 1);
      added.comments.push({
        id,
        user: { id: fakeActor.id },
        body: body<{ body: string }>(request).body,
        html_url: `${added.html_url}#issuecomment-${id}`,
      });
      return { status: 201 };
    });
    route(`POST ${path}/assignees`, (request) => {
      for (const login of body<{ assignees: string[] }>(request).assignees) {
        added.assignees.push({ id: login.length, login });
      }
      return { status: 201 };
    });
    route(`POST ${path}/labels`, (request) => {
      for (const name of body<{ labels: string[] }>(request).labels) {
        added.labels.push({ name });
      }
      return { data: added.labels };
    });
    return added;
  };

  route(`GET ${base}`, () => ({
    data: { default_branch: "main", owner: world.owner },
  }));
  routes.set(`GET ${base}/contents/.nibfin/settings.json`, configFile(config));
  route(`GET ${base}/git/ref/heads/main`, () => ({
    data: { object: { sha: world.commits[0] } },
  }));
  route(`GET ${base}/commits`, (request) => {
    const from = world.commits.indexOf(request.query.get("sha")!);
    return {
      data: world.commits.slice(from).map((sha) => ({
        sha,
        commit: { committer: { date: "2026-12-07T00:00:00Z" } },
      })),
    };
  });
  for (const letter of "abcdef") {
    const sha = commit(letter);
    route(`GET ${base}/commits/${sha}/statuses`, (request) =>
      paged(world.statuses.get(sha) ?? [])(request));
    route(`POST ${base}/statuses/${sha}`, (request) => ({
      status: 201,
      data: addStatus(sha, body<FakeStatus>(request)),
    }));
  }
  for (const file of ["test.yml", "deploy.yml", "e2e.yml"]) {
    route(`GET ${base}/actions/workflows/${file}/runs`, () => ({
      data: {
        total_count: world.runs.length,
        workflow_runs: world.runs.filter((run) => run.file === file),
      },
    }));
    route(`POST ${base}/actions/workflows/${file}/dispatches`, () => {
      if (world.dispatchAnswer !== undefined) {
        return world.dispatchAnswer;
      }
      world.dispatched.push(file);
      const run = addRun(file);
      return world.answersRunId
        ? { data: { workflow_run_id: run.id, html_url: run.html_url } }
        : { status: 204 };
    });
  }
  route(`GET ${base}/pulls`, () => ({
    data: world.pulls.map((pull) => ({
      number: pull.number,
      state: "closed",
      merged_at: pull.mergedAt ?? "2026-12-07T01:00:00Z",
      updated_at: pull.mergedAt ?? "2026-12-07T01:00:00Z",
      head: { ref: pull.ref, sha: "head" },
      base: { ref: "main" },
      merge_commit_sha: pull.mergeSha,
      html_url: `https://github.com/acme/app/pull/${pull.number}`,
    })),
  }));
  route(`GET ${base}/issues`, (request) => {
    const open = request.query.get("state") === "open";
    return paged(world.issues.filter((i) => !open || i.state === "open"))(request);
  });
  route(`POST ${base}/issues`, (request) => ({
    status: 201,
    data: addIssue(body<{ title: string; body: string }>(request)),
  }));

  /** The newest own status of `sha` as `[state, description]`. */
  const status = (sha = world.commits[0]) => {
    const newest = world.statuses.get(sha)?.[0];
    return newest === undefined ? undefined : [newest.state, newest.description];
  };
  /** Completes the newest run. */
  const finish = (conclusion = "success") => {
    Object.assign(world.runs.at(-1)!, { status: "completed", conclusion });
  };
  /** Refuses the given write route from now on. */
  const refuse = (key: string) => routes.set(key, failure(403, "Not accessible"));

  return { github, world, addStatus, addRun, addIssue, status, finish, refuse };
}
