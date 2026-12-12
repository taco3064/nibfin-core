// The GitHub reads and writes of `init` in one repository, all with the user's own
// token, so GitHub enforces the user's rights on each (Proposal R14.1). Each failure
// has the code `gh nibfin init` gives it.
import { isPlanGated } from "../github/plan-gated.ts";
import { type Contents, contentsOf } from "./contents.ts";
import { call, CallFailed, type GitHubDeps, record } from "./github.ts";
import { WorkerError } from "./http.ts";
import type { Rule } from "./init-ruleset.ts";

type Code =
  | "REPO_UNREADABLE"
  | "GITHUB_API_FAILED"
  | "REPO_WRITE_FAILED"
  | "WORKFLOWS_UNREADABLE";

/** What a refused write under `.github/workflows` may lack. */
const permissionHint =
  "writing .github/workflows needs the installation to accept the App's Workflows " +
  "write permission";

export interface Label {
  name: string;
  color: string;
  description: string;
}

export interface PullRequest {
  number: number;
  url: string;
}

/** The required status checks of classic branch protection, as GitHub returns them. */
export interface ProtectionChecks {
  strict?: unknown;
  contexts?: unknown;
  checks?: unknown;
}

export interface Workflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

function failed(code: Code, what: string, error: unknown): unknown {
  if (!(error instanceof CallFailed)) {
    return error;
  }
  const { status } = error;
  if (status === 401) {
    const message = "GitHub did not accept the token";
    return new WorkerError(401, "USER_TOKEN_INVALID", message);
  }
  const hint = code === "REPO_WRITE_FAILED" && [403, 404, 422].includes(status)
    ? `; ${permissionHint}`
    : "";
  return new WorkerError(502, code, `${what} failed (${status})${hint}`);
}

const refPath = (branch: string) =>
  branch.split("/").map(encodeURIComponent).join("/");

function sha(data: unknown, code: Code, what: string): string {
  const found = record(data).sha;
  if (typeof found !== "string") {
    throw new WorkerError(502, code, `${what}: GitHub returned no SHA`);
  }
  return found;
}

function list(data: unknown, code: Code, what: string): Record<string, unknown>[] {
  if (!Array.isArray(data)) {
    throw new WorkerError(502, code, `${what}: GitHub returned no list`);
  }
  return data.map(record);
}

export class RepoCalls {
  private readonly deps: GitHubDeps;
  private readonly token: string;
  private readonly owner: string;
  private readonly base: string;

  /** `repo` is `owner/name` as GitHub names it. */
  constructor(deps: GitHubDeps, token: string, repo: string) {
    this.deps = deps;
    this.token = token;
    const [owner, name] = repo.split("/");
    this.owner = owner;
    this.base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  }

  /** The answer's data; undefined for a 404 when `absent` says one is expected. */
  private async send(
    code: Code,
    what: string,
    method: string,
    path: string,
    options: { body?: unknown; absent?: boolean; done?: () => Promise<boolean> } = {},
  ): Promise<unknown> {
    const { body, absent = false, done } = options;
    const request = { method, path: `${this.base}${path}`, auth: this.token, body, done };
    try {
      const answer = await call(this.deps, request, absent);
      return answer.status === 404 ? undefined : answer.data;
    } catch (error) {
      throw failed(code, what, error);
    }
  }

  /**
   * A read whose answer may be that the repository's plan lacks the feature (R3.55):
   * undefined then.
   */
  private async planRead(what: string, path: string) {
    const request = { method: "GET", path: `${this.base}${path}`, auth: this.token };
    try {
      return await call(this.deps, request, true);
    } catch (error) {
      if (error instanceof CallFailed && isPlanGated(error.status, error.message)) {
        return undefined;
      }
      throw failed("GITHUB_API_FAILED", what, error);
    }
  }

  /** Undefined when `branch` has no protection that requires status checks. */
  async protectionChecks(branch: string): Promise<ProtectionChecks | undefined> {
    const what = `Reading the required status checks of the branch ${branch}`;
    const path = `/branches/${refPath(branch)}/protection/required_status_checks`;
    const answer = await this.planRead(what, path);
    return answer === undefined || answer.status === 404
      ? undefined
      : record(answer.data);
  }

  /** Sets the fields, so sending it again changes nothing. */
  async patchProtectionChecks(
    branch: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const what = `Updating the required status checks of the branch ${branch}`;
    const path = `/branches/${refPath(branch)}/protection/required_status_checks`;
    await this.send("GITHUB_API_FAILED", what, "PATCH", path, { body });
  }

  /** The file at `path` and `ref`; undefined when there is none. */
  async file(
    path: string,
    ref: string,
    code: "REPO_UNREADABLE" | "WORKFLOWS_UNREADABLE",
  ): Promise<Contents | undefined> {
    const what = `Reading ${path} at ${ref}`;
    const url = `/contents/${refPath(path)}?ref=${encodeURIComponent(ref)}`;
    const data = await this.send(code, what, "GET", url, { absent: true });
    if (data === undefined) {
      return undefined;
    }
    try {
      return contentsOf(data) ?? { problem: "not-file" };
    } catch {
      // Content that is not base64.
      return { problem: "not-file" };
    }
  }

  /** Every item under `key` of the paged answer at `path`. */
  private async paged(what: string, path: string, key: string) {
    const out: Record<string, unknown>[] = [];
    let more = true;
    for (let page = 1; more; page += 1) {
      const url = `${path}per_page=100&page=${page}`;
      const data = record(await this.send("WORKFLOWS_UNREADABLE", what, "GET", url));
      const found = list(data[key], "WORKFLOWS_UNREADABLE", what);
      out.push(...found);
      more = found.length === 100 && out.length < Number(data.total_count);
    }
    return out;
  }

  async workflows(): Promise<Workflow[]> {
    const what = "Listing the workflows";
    const found = await this.paged(what, "/actions/workflows?", "workflows");
    return found.map(({ id, name, path, state }) => ({
      id: Number(id), name: String(name), path: String(path), state: String(state),
    }));
  }

  /** The id of the workflow's latest run on a pull request. */
  async latestPullRequestRun(workflow: number): Promise<number | undefined> {
    const what = `Reading the pull request runs of the workflow ${workflow}`;
    const path = `/actions/workflows/${workflow}/runs?event=pull_request&per_page=1`;
    const data = await this.send("WORKFLOWS_UNREADABLE", what, "GET", path);
    const [run] = list(record(data).workflow_runs, "WORKFLOWS_UNREADABLE", what);
    return run === undefined ? undefined : Number(run.id);
  }

  /** The jobs of the run's latest execution. */
  async runJobs(run: number): Promise<Array<{ id: number; name: string }>> {
    const what = `Reading the jobs of the run ${run}`;
    const path = `/actions/runs/${run}/jobs?filter=latest&`;
    return (await this.paged(what, path, "jobs")).map(({ id, name }) =>
      ({ id: Number(id), name: typeof name === "string" ? name : "" }));
  }

  /** The id of the app that reports a job's check run, 0 when GitHub does not say. */
  async checkRunApp(job: number): Promise<number> {
    const what = `Reading the check run ${job}`;
    const path = `/check-runs/${job}`;
    const data = await this.send("WORKFLOWS_UNREADABLE", what, "GET", path);
    const { id } = record(record(data).app);
    return typeof id === "number" ? id : 0;
  }

  /** The names of every label of the repository. */
  async labels(): Promise<string[]> {
    const what = "Reading the labels";
    const names: string[] = [];
    for (let page = 1; ; page += 1) {
      const path = `/labels?per_page=100&page=${page}`;
      const data = await this.send("GITHUB_API_FAILED", what, "GET", path);
      const found = list(data, "GITHUB_API_FAILED", what);
      names.push(...found.map((item) => String(item.name)));
      if (found.length < 100) {
        return names;
      }
    }
  }

  async createLabel(label: Label): Promise<void> {
    const wanted = label.name.toLowerCase();
    const done = async () =>
      (await this.labels()).some((name) => name.toLowerCase() === wanted);
    const what = `Creating the label ${label.name}`;
    await this.send("GITHUB_API_FAILED", what, "POST", "/labels", { body: label, done });
  }

  async renameLabel(from: string, to: string): Promise<void> {
    const what = `Renaming the label ${from} to ${to}`;
    const path = `/labels/${encodeURIComponent(from)}`;
    const body = { new_name: to };
    await this.send("GITHUB_API_FAILED", what, "PATCH", path, { body });
  }

  /** The paths of the files under `.github/workflows` at `ref`. */
  async workflowFiles(ref: string): Promise<Set<string>> {
    const what = `Reading .github/workflows at ${ref}`;
    const path = `/contents/.github/workflows?ref=${encodeURIComponent(ref)}`;
    const data = await this.send(
      "REPO_UNREADABLE", what, "GET", path, { absent: true });
    const found = data === undefined ? [] : list(data, "REPO_UNREADABLE", what);
    return new Set(found.map((item) => String(item.path)));
  }

  /** The commit `branch` points to, or "" when there is no such branch. */
  async head(branch: string): Promise<string> {
    const what = `Reading the branch ${branch}`;
    const path = `/git/ref/heads/${refPath(branch)}`;
    const data = await this.send(
      "REPO_UNREADABLE", what, "GET", path, { absent: true });
    return data === undefined
      ? ""
      : sha(record(data).object, "REPO_UNREADABLE", what);
  }

  async commit(id: string): Promise<{ tree: string; parents: string[] }> {
    const what = `Reading the commit ${id}`;
    const path = `/git/commits/${encodeURIComponent(id)}`;
    const data = await this.send("REPO_UNREADABLE", what, "GET", path);
    const { tree, parents } = record(data);
    return {
      tree: sha(tree, "REPO_UNREADABLE", what),
      parents: list(parents, "REPO_UNREADABLE", what)
        .map((parent) => sha(parent, "REPO_UNREADABLE", what)),
    };
  }

  /** A new tree like `base` without the files at `paths`. */
  async deletingTree(base: string, paths: readonly string[]): Promise<string> {
    const what = "Writing the tree";
    // A path is deleted by an entry whose `sha` is null.
    const tree = paths.map((path) => ({ path, mode: "100644", type: "blob", sha: null }));
    const body = { base_tree: base, tree };
    const data = await this.send(
      "REPO_WRITE_FAILED", what, "POST", "/git/trees", { body });
    return sha(data, "REPO_WRITE_FAILED", what);
  }

  async writeCommit(message: string, tree: string, parent: string): Promise<string> {
    const what = "Writing the commit";
    const body = { message, tree, parents: [parent] };
    const data = await this.send(
      "REPO_WRITE_FAILED", what, "POST", "/git/commits", { body });
    return sha(data, "REPO_WRITE_FAILED", what);
  }

  async createBranch(branch: string, id: string): Promise<void> {
    const what = `Creating the branch ${branch}`;
    const body = { ref: `refs/heads/${branch}`, sha: id };
    const done = async () => (await this.head(branch)) === id;
    await this.send("REPO_WRITE_FAILED", what, "POST", "/git/refs", { body, done });
  }

  async forceBranch(branch: string, id: string): Promise<void> {
    const what = `Updating the branch ${branch}`;
    const path = `/git/refs/heads/${refPath(branch)}`;
    const body = { sha: id, force: true };
    await this.send("REPO_WRITE_FAILED", what, "PATCH", path, { body });
  }

  /** The open PR from `branch` of this repository. */
  async openPull(branch: string): Promise<PullRequest | undefined> {
    const what = `Reading the open PRs from ${branch}`;
    const head = encodeURIComponent(`${this.owner}:${branch}`);
    const path = `/pulls?state=open&head=${head}`;
    const data = await this.send("REPO_UNREADABLE", what, "GET", path);
    const [first] = list(data, "REPO_UNREADABLE", what);
    return first === undefined
      ? undefined
      : { number: Number(first.number), url: String(first.html_url) };
  }

  async createPull(
    pull: { title: string; head: string; base: string; body: string },
  ): Promise<void> {
    const what = `Opening the PR from ${pull.head}`;
    const done = async () => (await this.openPull(pull.head)) !== undefined;
    await this.send("REPO_WRITE_FAILED", what, "POST", "/pulls", { body: pull, done });
  }

  /** Changes the repository's settings named in `fields`; answers GitHub's data. */
  async updateSettings(
    fields: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const what = "Updating the repository settings";
    return record(
      await this.send("GITHUB_API_FAILED", what, "PATCH", "", { body: fields }),
    );
  }

  /**
   * The active rules on `branch`, of every ruleset; undefined when the repository's
   * plan has no rulesets (R3.55).
   */
  async branchRules(branch: string): Promise<Rule[] | undefined> {
    const what = `Reading the rules of the branch ${branch}`;
    const rules: Rule[] = [];
    let full = true;
    for (let page = 1; full; page += 1) {
      const path = `/rules/branches/${refPath(branch)}?per_page=100&page=${page}`;
      const answer = await this.planRead(what, path);
      if (answer === undefined) {
        return undefined;
      }
      if (answer.status === 404) {
        return [];
      }
      const found = list(answer.data, "GITHUB_API_FAILED", what);
      rules.push(...found);
      full = found.length === 100;
    }
    return rules;
  }

  async ruleset(id: number): Promise<Record<string, unknown>> {
    const what = `Reading the ruleset ${id}`;
    const path = `/rulesets/${id}`;
    return record(await this.send("GITHUB_API_FAILED", what, "GET", path));
  }

  /** `done` says whether the branch's rules already provide what is created. */
  async createRuleset(
    body: { name: string },
    done: () => Promise<boolean>,
  ): Promise<void> {
    const what = `Creating the ruleset ${body.name}`;
    await this.send("GITHUB_API_FAILED", what, "POST", "/rulesets", { body, done });
  }

  /** Replaces the ruleset, so sending it again changes nothing. */
  async putRuleset(id: number, body: Record<string, unknown>): Promise<void> {
    const what = `Completing the ruleset ${id}`;
    await this.send("GITHUB_API_FAILED", what, "PUT", `/rulesets/${id}`, { body });
  }
}
