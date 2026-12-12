export type StageErrorCode =
  | "STAGE_INPUT_INVALID"
  | "STAGE_RESULT_INVALID"
  | "STAGE_BLOCKED"
  | "STAGE_WORKSPACE_MODIFIED"
  | "STAGE_GIT_FAILED"
  | "STAGE_PUSH_REJECTED"
  | "STAGE_PROTECTED_PATH"
  | "STAGE_HOST_MEMORY_LOW"
  | "STAGE_NO_PROGRESS"
  | "STAGE_REPAIR_ENDED"
  | "STAGE_CHOICE_INTERRUPTED"
  | "STAGE_BLOCKER_UNDELIVERED"
  | "STAGE_IMAGE_PULL_FAILED"
  | "STAGE_IMAGE_BUILD_FAILED";

/** A stage that stopped for a named reason. `cause` keeps the original error, if any. */
export class StageError extends Error {
  readonly code: StageErrorCode;

  constructor(code: StageErrorCode, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "StageError";
    this.code = code;
  }
}

/**
 * A failure the stage already asked a person about, with its own comment and
 * `pending`: the command reports `original` as the cause and asks no second time.
 */
export class PersonAskedError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super("A person was already asked about this failure", { cause: original });
    this.name = "PersonAskedError";
    this.original = original;
  }
}

/**
 * A stage that exited 0 without progress while the route still asks for the same
 * stage and reason (#674). `temporary` when waiting is likely to fix it (GitHub
 * still computing mergeability).
 */
export class NoProgressError extends StageError {
  readonly temporary: boolean;

  constructor(message: string, temporary: boolean) {
    super("STAGE_NO_PROGRESS", message);
    this.name = "NoProgressError";
    this.temporary = temporary;
  }
}
