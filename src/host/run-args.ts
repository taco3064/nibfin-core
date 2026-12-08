// The fixed argument list nibfin-host creates each job container with
// (src/host/README.md, "Job containers").
import { join } from "node:path";
import type { HostJob } from "./job.ts";
import { containerSocketPath } from "./job-socket.ts";
import { containerName, hostLabel, labelPrefix } from "./podman.ts";
import { connectionDir, type HostSettings } from "./settings.ts";

/** The CPU weight of a verification stage's container; agent jobs keep 100 (R5.95). */
const verifyCpuWeight = 10;

/** The `podman run` arguments for the job's stage, after `run --detach`. */
export function runArgs(
  job: HostJob,
  settings: HostSettings,
  jobDir: string,
  ref: string,
  model: string | undefined,
  connection?: string,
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
  const { limits } = settings;
  const limitArgs = limits.enabled
    ? ["--pids-limit", String(limits.pids), "--memory", limits.memory,
        "--cpus", limits.cpus, "--cgroup-conf", `memory.high=${limits.memoryHigh}`]
    : [];
  const named = [
    "--name", containerName(job.id, settings, connection),
    "--userns=keep-id:uid=1000,gid=1000",
    ...labels,
  ];
  const workspace = ["--volume", `${join(jobDir, "workspace")}:/workspace:Z`];
  // A named connection has a tool cache of its own, shared by its jobs only, so no
  // customer's command can change what another's runs (R5.100).
  const cache = connection === undefined
    ? "nibfin-tools:/nibfin/tools"
    : `${join(connectionDir(settings.dir, connection), "tools")}:/nibfin/tools:z`;
  const tools = ["--volume", cache];
  const toolEnv = [
    "--env", "NIBFIN_WORKSPACE=/workspace",
    "--env", "NIBFIN_TOOL_CACHE=/nibfin/tools",
  ];
  // A verification stage gets the checkout and the tools only: no token, job socket or
  // login (R3.69). Its lower CPU weight is a per-container setting like the limits,
  // so it is left out with them (R6.3).
  if (job.verifyStage !== undefined) {
    const weight = limits.enabled
      ? ["--cgroup-conf", `cpu.weight=${verifyCpuWeight}`]
      : [];
    return [...named, ...limitArgs, ...weight, ...workspace, ...tools, ...toolEnv,
      ref, "nibfin", "verify-run", "--stage", job.verifyStage.stage];
  }
  const args = [
    ...named,
    "--volume", `${join(jobDir, "out")}:/nibfin/out:Z`,
    "--env", "NIBFIN_GITHUB_TOKEN",
    "--env", "NIBFIN_GITHUB_BOT",
    "--env", "NIBFIN_JOB",
    "--env", `NIBFIN_HOST_SOCKET=${containerSocketPath}`,
  ];
  if (job.stage === "verify") {
    return [...args, ref, "nibfin", "verify", "--repo", job.repo];
  }
  const target = job.issue === undefined
    ? ["--sha", job.sha!]
    : ["--issue", String(job.issue)];
  if (job.stage === "route") {
    return [...args, ref, "nibfin", "route", "--repo", job.repo, ...target];
  }
  const next = ["--env", "NIBFIN_NEXT_FILE=/nibfin/out/next.json"];
  if (job.stage === "finish") {
    return [...args, ...next, ref, "nibfin", "run", "--stage", "finish",
      "--repo", job.repo, ...target];
  }
  const provider = job.provider!;
  return [
    ...args,
    ...limitArgs,
    ...workspace,
    "--volume", `nibfin-home-${provider}:/nibfin/home`,
    ...tools,
    ...next,
    "--env", "NIBFIN_AGENT_HOME=/nibfin/home",
    ...toolEnv,
    "--env", `NIBFIN_MEMORY_REQUIRED=${limits.memory}`,
    ref, "nibfin", "run", "--stage", job.stage, "--repo", job.repo, ...target,
    "--provider", provider,
    ...(model === undefined ? [] : ["--model", model]),
    ...(job.reason === undefined ? [] : ["--reason", job.reason]),
  ];
}
