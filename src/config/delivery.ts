// The one definition of `waitForCi`, `verify` and `checks` in `.nibfin/settings.json`:
// how a repository's work is delivered, what is verified after a merge and which
// commands are its fast checks (Proposal R3.58, R7.15, R7.16, R7.23). The values of
// `verify` and `checks` are data only; nothing here runs a command or a workflow.
import type { GitHubClient } from "../github/client.ts";
import { absentProbe, readOptional } from "../github/errors.ts";
import type { Repo } from "../github/repo.ts";
import { readDefaultBranch } from "../github/workflow-dispatch.ts";
import { ConfigError } from "./errors.ts";
import {
  configFileName,
  legacyConfigFileName,
  movedConfigMessage,
} from "./file-name.ts";
import { checkKeys, describe, objectAt, type Problems } from "./problems.ts";
import { type NibfinConfig, parseNibfinConfig } from "./schema.ts";
import { readBuiltInSkillNames } from "./skills.ts";

/** One verification stage: an existing workflow, or a command for a Nibfin host. */
export type VerifyStep = ({ workflow: string } | { run: string }) & {
  /** How long the stage may run before it is cancelled and counted as failed. */
  timeoutMinutes?: number;
};

export interface VerifyStages {
  test?: VerifyStep;
  /** Only a workflow, so the deployment credentials stay on GitHub. */
  deploy?: { workflow: string; timeoutMinutes?: number };
  e2e?: VerifyStep;
}

export type Delivery =
  /** The merge waits for the pull request's CI, and delivery waits for CD. */
  | { mode: "traditional" }
  /** The merge delivers; `stages` is absent when there is no verification line. */
  | { mode: "verify-after-merge"; stages?: VerifyStages };

const stageNames = ["test", "deploy", "e2e"] as const;
const stepForms = ["workflow", "run"] as const;
const stepKeys = [...stepForms, "timeoutMinutes"] as const;

/** The wait limit of a stage that sets none (Proposal R3.79). */
export const defaultTimeoutMinutes = 15;

/** How long `step` may run, in minutes. */
export function timeoutMinutesOf(step: { timeoutMinutes?: number }): number {
  return step.timeoutMinutes ?? defaultTimeoutMinutes;
}
/** A file name without a directory part, with an extension GitHub takes workflows by. */
const workflowFileName = /^[^/\\\0]*\.ya?ml$/;

type StageName = (typeof stageNames)[number];

function readValue(
  value: unknown,
  form: (typeof stepForms)[number],
  path: string,
  problems: Problems,
): void {
  if (typeof value !== "string" || value === "") {
    problems.push(`${path}: expected a non-empty string`);
  } else if (form === "workflow" && !workflowFileName.test(value)) {
    const expected = "a workflow file name in .github/workflows/, such as ci.yml";
    problems.push(`${path}: expected ${expected}`);
  }
}

/** The step of one stage; `undefined` when it adds a problem. */
function readStep(
  value: unknown,
  stage: StageName,
  problems: Problems,
): VerifyStep | undefined {
  const path = `$.verify.${stage}`;
  const object = objectAt(value, path, problems);
  if (object === undefined) {
    return undefined;
  }
  const before = problems.length;
  checkKeys(object, path, stepKeys, problems);
  const forms = stepForms.filter((name) => Object.hasOwn(object, name));
  if (forms.length !== 1) {
    problems.push(`${path}: expected exactly one of workflow or run`);
  }
  for (const form of forms) {
    if (stage === "deploy" && form === "run") {
      problems.push(`${path}.run: deploy accepts only workflow`);
    } else {
      readValue(object[form], form, `${path}.${form}`, problems);
    }
  }
  const { timeoutMinutes } = object;
  if (Object.hasOwn(object, "timeoutMinutes") &&
    !(Number.isSafeInteger(timeoutMinutes) && (timeoutMinutes as number) >= 1)) {
    const expected = "a whole number of minutes, 1 or more";
    problems.push(`${path}.timeoutMinutes: expected ${expected}`);
  }
  return problems.length === before ? (object as VerifyStep) : undefined;
}

function readVerify(value: unknown, problems: Problems): VerifyStages | undefined {
  const object = objectAt(value, "$.verify", problems);
  if (object === undefined) {
    return undefined;
  }
  if (Object.keys(object).length === 0) {
    problems.push(`$.verify: expected at least one of ${stageNames.join(", ")}`);
  }
  checkKeys(object, "$.verify", stageNames, problems);
  const stages: Partial<Record<StageName, VerifyStep>> = {};
  for (const stage of stageNames.filter((name) => Object.hasOwn(object, name))) {
    const step = readStep(object[stage], stage, problems);
    if (step !== undefined) {
      stages[stage] = step;
    }
  }
  // `readStep` gives `deploy` no `run` step, which the shared record type cannot say.
  return stages as VerifyStages;
}

/** The commands of `checks`; `undefined` when it adds a problem. */
function readChecks(value: unknown, problems: Problems): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    problems.push("$.checks: expected a non-empty array of commands");
    return undefined;
  }
  const before = problems.length;
  value.forEach((command: unknown, index) => {
    if (typeof command !== "string" || command === "") {
      problems.push(`$.checks[${index}]: expected a non-empty string`);
    }
  });
  return problems.length === before ? (value as string[]) : undefined;
}

/**
 * Checks `waitForCi`, `verify` and `checks` of the file's top-level object. A key is
 * returned only when it is present; what is wrong with it is added to `problems`.
 * `verify` is checked even when `waitForCi` leaves it without effect.
 */
export function readDeliverySettings(
  root: Record<string, unknown>,
  problems: Problems,
): Pick<NibfinConfig, "waitForCi" | "verify" | "checks"> {
  const settings: Pick<NibfinConfig, "waitForCi" | "verify" | "checks"> = {};
  if (Object.hasOwn(root, "waitForCi")) {
    const { waitForCi } = root;
    if (typeof waitForCi === "boolean") {
      settings.waitForCi = waitForCi;
    } else {
      const got = describe(waitForCi);
      problems.push(`$.waitForCi: expected true or false, got ${got}`);
    }
  }
  if (Object.hasOwn(root, "verify")) {
    const verify = readVerify(root.verify, problems);
    if (verify !== undefined) {
      settings.verify = verify;
    }
  }
  if (Object.hasOwn(root, "checks")) {
    const checks = readChecks(root.checks, problems);
    if (checks !== undefined) {
      settings.checks = checks;
    }
  }
  return settings;
}

/**
 * The delivery mode and verification stages a parsed config gives. With `waitForCi`
 * there is no verification line, whatever `verify` holds.
 */
export function deliveryOf(config: NibfinConfig): Delivery {
  if (config.waitForCi === true) {
    return { mode: "traditional" };
  }
  return config.verify === undefined
    ? { mode: "verify-after-merge" }
    : { mode: "verify-after-merge", stages: config.verify };
}

/** The delivery `.nibfin/settings.json` gives at `sha`, read by `readSettingsAt`. */
export async function readDeliveryAt(
  client: GitHubClient,
  repo: Repo,
  sha: string,
  options: { builtInDir?: string } = {},
): Promise<Delivery> {
  return deliveryOf(await readSettingsAt(client, repo, sha, options));
}

/**
 * `.nibfin/settings.json` at `sha`, read through the GitHub API and validated as a Job
 * validates it. `sha` is a commit or a branch name (the contents API's
 * `ref` takes either; a branch gives its current file). The caller passes one it knows is
 * on the default branch; this does not check that. No file gives the defaults, unless the
 * old root `.nibfin.json` is there, which is `CONFIG_INVALID`. A failed read is
 * `GITHUB_READ_FAILED`, never the defaults; a file a Job would reject is
 * `CONFIG_INVALID`.
 */
export async function readSettingsAt(
  client: GitHubClient,
  repo: Repo,
  sha: string,
  options: { builtInDir?: string } = {},
): Promise<NibfinConfig> {
  const where = `${repo.owner}/${repo.repo} at ${sha}`;
  const readFileAt = (path: string) =>
    readOptional(`read ${path} of ${where}`, () =>
      client.request("GET /repos/{owner}/{repo}/contents/{path}", {
        ...repo,
        path,
        ref: sha,
        request: absentProbe,
      }));
  const response = await readFileAt(configFileName);
  if (response === undefined) {
    if (await readFileAt(legacyConfigFileName) !== undefined) {
      throw new ConfigError("CONFIG_INVALID", movedConfigMessage);
    }
    return { tools: {}, skills: {}, models: {} };
  }
  const file = response.data;
  // A directory answers with a list; a submodule, or a symlink that does not lead to a
  // file of the repository, with its own type.
  if (Array.isArray(file) || file.type !== "file") {
    const message = `${configFileName} is not a regular file`;
    throw new ConfigError("CONFIG_INVALID", message);
  }
  // GitHub leaves the content out of a file over 1 MB.
  if (file.encoding === "none") {
    const message = `${configFileName} is too large to read`;
    throw new ConfigError("CONFIG_INVALID", message);
  }
  const text = Buffer.from(file.content, "base64").toString("utf8");
  const skillNames = await readBuiltInSkillNames(options.builtInDir);
  return parseNibfinConfig(text, skillNames);
}

/**
 * The delivery mode of `repo`, from `.nibfin/settings.json` on its default branch, for
 * callers with or without a checkout. A Job client's read cache shares the up to three
 * requests until its next write, so repeated calls in one Job do not read GitHub again.
 */
export async function readDeliveryMode(
  client: GitHubClient,
  repo: Repo,
): Promise<Delivery["mode"]> {
  const branch = await readDefaultBranch(client, repo);
  return (await readDeliveryAt(client, repo, branch)).mode;
}
