// The fixed argument list nibfin-host creates each job container with
// (src/host/README.md, "Job containers").
import { join } from "node:path";
import type { HostJob } from "./job.ts";
import { containerSocketPath } from "./job-socket.ts";
import { entrypointPath, jobMounts, jobUser } from "./official-layout.ts";
import { containerName, hostLabel, labelPrefix } from "./podman.ts";
import { connectionDir, type HostSettings, isHosting } from "./settings.ts";

/** The CPU weight of a verification stage's container; agent jobs keep 100 (R5.95). */
const verifyCpuWeight = 10;
/**
 * The CPU shares of a verification stage's image build, which podman build takes in
 * place of a weight: the lowest, so agent jobs get the CPU first.
 */
export const verifyBuildCpuShares = 2;

/** The project image a job runs in, in place of the official one (R7.20). */
export interface ProjectRun {
  ref: string;
  /** The official image's working directory. */
  workdir: string;
  /** When the job's own image build started; its time counts as the job's (R5.101). */
  buildStartedAt?: number;
}

/** The `podman run` arguments for the job's stage, after `run --detach`. */
export function runArgs(
  job: HostJob,
  settings: HostSettings,
  jobDir: string,
  ref: string,
  model: string | undefined,
  connection?: string,
  project?: ProjectRun,
): string[] {
  const labels = [
    ["repo", job.repo],
    ["issue", job.issue?.toString()],
    ["sha", job.sha],
    ["job", job.id],
    ["stage", job.stage],
    ["provider", job.provider],
    ["verify-stage", job.verifyStage?.stage],
    ["verify-target", job.verifyStage?.target],
  ].flatMap(([name, value]) =>
    value === undefined ? [] : ["--label", `${labelPrefix}.${name}=${value}`]);
  labels.push("--label", hostLabel(settings, connection));
  if (project?.buildStartedAt !== undefined) {
    const started = new Date(project.buildStartedAt).toISOString();
    labels.push("--label", `${labelPrefix}.build-started=${started}`);
  }
  const image = project?.ref ?? ref;
  // The Containerfile may change the image's user, user database and `PATH`, so the
  // user, its home, the working directory and the entrypoint come from the host.
  const official = project === undefined
    ? []
    : [
        "--user", `${jobUser.uid}:${jobUser.gid}`,
        "--env", `HOME=${jobUser.home}`,
        "--workdir", project.workdir,
        "--entrypoint", JSON.stringify([entrypointPath]),
      ];
  const { limits } = settings;
  const limitArgs = limits.enabled
    ? ["--pids-limit", String(limits.pids), "--memory", limits.memory,
        "--cpus", limits.cpus, "--cgroup-conf", `memory.high=${limits.memoryHigh}`]
    : [];
  const named = [
    "--name", containerName(job.id, settings, connection),
    `--userns=keep-id:uid=${jobUser.uid},gid=${jobUser.gid}`,
    ...labels,
    ...official,
  ];
  const workspace = ["--volume", `${join(jobDir, "workspace")}:${jobMounts.workspace}:Z`];
  // A hosting connection has a tool cache of its own, shared by its jobs only, so no
  // customer's command can change what another's runs (R5.100). The station owner's
  // connections share one.
  const cache = isHosting(settings, connection)
    ? `${join(connectionDir(settings.dir, connection), "tools")}:${jobMounts.tools}:z`
    : `nibfin-tools:${jobMounts.tools}`;
  const tools = ["--volume", cache];
  const toolEnv = [
    "--env", `NIBFIN_WORKSPACE=${jobMounts.workspace}`,
    "--env", `NIBFIN_TOOL_CACHE=${jobMounts.tools}`,
  ];
  // A verification stage gets the checkout and the tools only: no token, job socket or
  // login (R3.69). Its lower CPU weight is a per-container setting like the limits,
  // so it is left out with them (R6.3).
  if (job.verifyStage !== undefined) {
    const weight = limits.enabled
      ? ["--cgroup-conf", `cpu.weight=${verifyCpuWeight}`]
      : [];
    return [...named, ...limitArgs, ...weight, ...workspace, ...tools, ...toolEnv,
      image, "nibfin", "verify-run", "--stage", job.verifyStage.stage];
  }
  const args = [
    ...named,
    "--volume", `${join(jobDir, "out")}:${jobMounts.out}:Z`,
    "--env", "NIBFIN_GITHUB_TOKEN",
    "--env", "NIBFIN_GITHUB_BOT",
    "--env", "NIBFIN_JOB",
    "--env", `NIBFIN_HOST_SOCKET=${containerSocketPath}`,
  ];
  if (job.stage === "verify") {
    return [...args, image, "nibfin", "verify", "--repo", job.repo];
  }
  const target = job.issue === undefined
    ? ["--sha", job.sha!]
    : ["--issue", String(job.issue)];
  if (job.stage === "route") {
    return [...args, image, "nibfin", "route", "--repo", job.repo, ...target];
  }
  const next = ["--env", `NIBFIN_NEXT_FILE=${jobMounts.out}/next.json`];
  if (job.stage === "finish") {
    return [...args, ...next, image, "nibfin", "run", "--stage", "finish",
      "--repo", job.repo, ...target];
  }
  const provider = job.provider!;
  return [
    ...args,
    ...limitArgs,
    ...workspace,
    "--volume", `nibfin-home-${provider}:${jobMounts.home}`,
    ...tools,
    ...next,
    "--env", `NIBFIN_AGENT_HOME=${jobMounts.home}`,
    ...toolEnv,
    "--env", `NIBFIN_MEMORY_REQUIRED=${limits.memory}`,
    image, "nibfin", "run", "--stage", job.stage, "--repo", job.repo, ...target,
    "--provider", provider,
    ...(model === undefined ? [] : ["--model", model]),
    ...(job.reason === undefined ? [] : ["--reason", job.reason]),
  ];
}
