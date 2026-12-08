// The checkouts nibfin-host makes into a job's directory before its container starts.
// Each Git child runs without hooks or a credential helper, and the job token is only
// ever in the environment of the one child that reads from GitHub.
import { join } from "node:path";
import { childEnvironment } from "../agent/environment.ts";
import { gitAuthEnvironment, type GitRunner, redactToken } from "../stages/git.ts";
import { HostError } from "./errors.ts";
import type { HostJob } from "./job.ts";
import type { JobLog } from "./job-log.ts";

/**
 * One Git child; `auth` puts the token in its environment only. A failure is
 * `STAGE_GIT_FAILED` with Git's error, token masked.
 */
async function run(
  git: GitRunner,
  args: readonly string[],
  cwd: string,
  auth: { url: string; token: string } | undefined,
  what: string,
  log: JobLog,
): Promise<void> {
  const env = childEnvironment(process.env, {
    GIT_TERMINAL_PROMPT: "0",
    ...(auth === undefined ? {} : gitAuthEnvironment(auth.token, auth.url)),
  });
  const all = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", ...args];
  const output = await git({ args: all, cwd, env });
  if (output.exitCode !== 0) {
    const stderr = auth === undefined
      ? output.stderr
      : redactToken(output.stderr, auth.token);
    log.sink.write(stderr);
    throw new HostError("STAGE_GIT_FAILED", `${what} failed: ${stderr.trim()}`);
  }
}

/** A shallow clone of the repository `repo`; the stored URL has no credential. */
export async function cloneRepository(
  git: GitRunner,
  repo: string,
  token: string,
  jobDir: string,
  log: JobLog,
): Promise<void> {
  const url = `https://github.com/${repo}.git`;
  const args = [
    "clone", "--quiet", "--depth", "1", "--no-tags", "--template=",
    url, join(jobDir, "workspace"),
  ];
  await run(git, args, jobDir, { url, token }, `git clone ${repo}`, log);
  log.line(`Checked out ${repo}`);
}

/**
 * A shallow checkout of exactly the commit a verification stage verifies. Only the
 * fetch gets the token, and no remote is stored. `proceed` runs after each step and
 * throws to end the checkout.
 */
export async function fetchTarget(
  git: GitRunner,
  { repo, verifyStage }: HostJob,
  token: string,
  jobDir: string,
  log: JobLog,
  proceed: () => void,
): Promise<void> {
  const { target } = verifyStage!;
  const url = `https://github.com/${repo}.git`;
  const workspace = join(jobDir, "workspace");
  const steps = [
    { args: ["init", "--quiet", "--template=", workspace] },
    {
      args: ["-C", workspace, "fetch", "--quiet", "--depth", "1", "--no-tags",
        url, target],
      auth: { url, token },
    },
    { args: ["-C", workspace, "checkout", "--quiet", "--detach", "FETCH_HEAD"] },
  ];
  for (const { args, auth } of steps) {
    const what = `git ${args.includes("fetch") ? "fetch" : "checkout"} ${repo}`;
    await run(git, args, jobDir, auth, what, log);
    proceed();
  }
  log.line(`Checked out ${repo} at ${target}`);
}
