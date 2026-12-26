// What nibfin-host relies on in the official Nibfin image's layout and in a job
// container's mounts. The host's run arguments and `nibfin image-check`, which compares
// a project image with the official one, use the same values (Proposal R7.20, R7.21).

/**
 * The init program that runs as PID 1 of every job container and reaps orphaned
 * processes. The statically linked build loads neither the image's C library nor
 * `/etc/ld.so.preload`, which a project image could change.
 */
const initPath = "/usr/bin/tini-static";

/** Files and whole trees that must be identical in a project image. */
export const fixedPaths = [
  "/opt/nibfin",
  "/usr/local/lib/node_modules/@anthropic-ai/claude-code",
  "/usr/local/lib/node_modules/rulesync",
  "/usr/local/bin/node",
  "/usr/local/bin/nibfin",
  "/usr/local/bin/claude",
  "/usr/local/bin/rulesync",
  initPath,
] as const;

/** The commands a job runs by name, so `PATH` must pick the official file for each. */
export const guardedCommands = [
  "nibfin",
  "node",
  "claude",
  "rulesync",
  "docker-entrypoint.sh",
] as const;

/** The official image's configured entrypoint. */
export const officialEntrypoint: readonly string[] = ["docker-entrypoint.sh"];

/** The same program by absolute path, which no `PATH` entry can replace. */
export const entrypointPath = "/usr/local/bin/docker-entrypoint.sh";

/**
 * The entrypoint nibfin-host gives every job container: the init program, which runs the
 * image's entrypoint script and through it the job's command as its child.
 */
export const jobEntrypoint: readonly string[] = [initPath, "--", entrypointPath];

/** The only variables a project image may set (Proposal R7.18). */
export const projectVariables = [
  "JAVA_HOME",
  "RUSTUP_HOME",
  "CARGO_HOME",
  "GOPATH",
  "PATH",
] as const;

/** The job container's mount destinations. */
export const jobMounts = {
  workspace: "/workspace",
  tools: "/nibfin/tools",
  out: "/nibfin/out",
  home: "/nibfin/home",
  /** The directory of the project's Proposal, mounted read-only. */
  proposal: "/nibfin/proposal",
} as const;

/** The files the container tools mount over in every container they run. */
export const mountedFiles = [
  "/etc/hosts",
  "/etc/hostname",
  "/etc/resolv.conf",
  "/run/.containerenv",
] as const;

/** The destinations Podman and the container runtime mount by default. */
export const runtimeMounts = [
  "/proc",
  "/sys",
  "/dev",
  "/dev/shm",
  "/dev/pts",
  "/dev/mqueue",
  ...mountedFiles,
] as const;

/** The official image's non-root user `node` and its home. */
export const jobUser = { uid: 1000, gid: 1000, home: "/home/node" } as const;
