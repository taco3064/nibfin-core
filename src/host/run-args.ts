// The fixed argument list nibfin-host creates each job container with
// (src/host/README.md, "Job containers").
import { join } from "node:path";
import type { HostJob } from "./job.ts";
import { resultFile } from "./job-result.ts";
import { containerSocketPath } from "./job-socket.ts";
import { jobEntrypoint, jobMounts, jobUser } from "./official-layout.ts";
import { containerName, hostLabel, labelPrefix } from "./podman.ts";
import { connectionDir, type HostSettings, isHosting } from "./settings.ts";

/** A job container's process limit (R6.2). */
const pidsLimit = 4096;
/** The CPU weight of a verification stage's container; agent jobs keep 100 (R5.95). */
const verifyCpuWeight = 10;
/**
 * The CPU shares of a verification stage's image build, which podman build takes in
 * place of a weight: the lowest, so agent jobs get the CPU first.
 */
export const verifyBuildCpuShares = 2;

/** Puts a container into the station's resource budget, where it has one (R6.2). */
export const sliceArgs = ({ cgroup }: HostSettings): string[] =>
  cgroup === undefined ? [] : ["--cgroup-parent", cgroup.slice];

/** The project image a job runs in, in place of the official one (R7.20). */
export interface ProjectRun {
  ref: string;
  /** The official image's working directory. */
  workdir: string;
  /** When the job's own image build started; its time counts as the job's (R5.101). */
  buildStartedAt?: number;
}

/** The file of the job's Proposal, in the `proposal` directory of its job directory. */
export const proposalFile = "proposal.md";

/**
 * The `podman run` arguments for the job's stage, after `run --detach`.
 * `proposalVersion` is the version of the Proposal written for an agent stage.
 */
export function runArgs(
  job: HostJob,
  settings: HostSettings,
  jobDir: string,
  ref: string,
  model: string | undefined,
  connection?: string,
  project?: ProjectRun,
  proposalVersion?: number,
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
  // user, its home and the working directory come from the host. The host sets the
  // entrypoint of every image: it puts an init program in front as PID 1, which reaps
  // orphaned processes so that they do not use up the process limit.
  const official = project === undefined
    ? []
    : [
        "--user", `${jobUser.uid}:${jobUser.gid}`,
        "--env", `HOME=${jobUser.home}`,
        "--workdir", project.workdir,
      ];
  const named = [
    "--name", containerName(job.id, settings, connection),
    `--userns=keep-id:uid=${jobUser.uid},gid=${jobUser.gid}`,
    ...labels,
    ...official,
    "--entrypoint", JSON.stringify(jobEntrypoint),
    ...sliceArgs(settings),
    ...(settings.containerLimits ? ["--pids-limit", String(pidsLimit)] : []),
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
  // login (R3.69). Its lower CPU weight is a per-container setting like the process
  // limit, so it is left out with it (R6.3).
  if (job.verifyStage !== undefined) {
    const weight = settings.containerLimits
      ? ["--cgroup-conf", `cpu.weight=${verifyCpuWeight}`]
      : [];
    return [...named, ...weight, ...workspace, ...tools, ...toolEnv,
      image, "nibfin", "verify-run", "--stage", job.verifyStage.stage];
  }
  const args = [
    ...named,
    "--volume", `${join(jobDir, "out")}:${jobMounts.out}:Z`,
    "--env", "NIBFIN_GITHUB_TOKEN",
    "--env", "NIBFIN_GITHUB_BOT",
    "--env", "NIBFIN_JOB",
    "--env", `NIBFIN_HOST_SOCKET=${containerSocketPath}`,
    "--env", `NIBFIN_RESULT_FILE=${jobMounts.out}/${resultFile}`,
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
  const proposal = proposalVersion === undefined
    ? []
    : [
        "--volume", `${join(jobDir, "proposal")}:${jobMounts.proposal}:ro,Z`,
        "--env", `NIBFIN_PROPOSAL_FILE=${jobMounts.proposal}/${proposalFile}`,
        "--env", `NIBFIN_PROPOSAL_VERSION=${proposalVersion}`,
      ];
  return [
    ...args,
    ...workspace,
    "--volume", `nibfin-home-${provider}:${jobMounts.home}`,
    ...tools,
    ...proposal,
    ...next,
    "--env", `NIBFIN_AGENT_HOME=${jobMounts.home}`,
    ...toolEnv,
    "--env", `NIBFIN_MEMORY_REQUIRED=${settings.jobMemory}`,
    image, "nibfin", "run", "--stage", job.stage, "--repo", job.repo, ...target,
    "--provider", provider,
    ...(model === undefined ? [] : ["--model", model]),
    ...(job.reason === undefined ? [] : ["--reason", job.reason]),
  ];
}
