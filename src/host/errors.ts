// nibfin-host's own failures. Each carries the lowest cause code the host knows
// (Proposal R1.14); a code from the Worker or from Core is kept as it came.

export type HostErrorCode =
  | "HOST_SETTINGS_INVALID"
  | "HOST_KEY_INVALID"
  | "HOST_PROVIDER_UNKNOWN"
  | "HOST_CONTAINER_START_FAILED"
  | "HOST_PODMAN_FAILED"
  | "HOST_WORKER_UNREACHABLE"
  | "HOST_JOB_FAILED"
  | "JOB_INVALID"
  | "JOB_FAILED";

/** A host failure with its code; `cause` keeps the original error, if any. */
export class HostError extends Error {
  readonly code: string;

  constructor(code: HostErrorCode | (string & {}), message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "HostError";
    this.code = code;
  }
}
