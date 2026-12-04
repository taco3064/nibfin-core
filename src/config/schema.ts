import { readFile, realpath } from "node:fs/promises";
import { isRecord } from "../agent/json.ts";
import { type CliProvider, modelPattern, providers } from "../agent/provider.ts";
import { ConfigError, messageOf } from "./errors.ts";
import { offlineRequeueKey } from "./offline-requeue.ts";
import { resolveWorkspaceFile } from "./paths.ts";
import { readBuiltInSkillNames } from "./skills.ts";

export const configFileName = ".nibfin.json";
export const toolNames = ["node", "python", "go"] as const;
export const skillModes = ["extend", "override"] as const;
/**
 * The kinds of work a repository can choose a model for (Proposal R7.11). They are not
 * the skill names: `review` has no skill of its own, and a new skill adds no kind.
 */
const modelWorks = ["scope", "shape", "deliver", "accept", "review", "repair"] as const;

export type ToolName = (typeof toolNames)[number];
/**
 * The name of a built-in skill: a directory of Core's own `skills/` that holds a
 * `SKILL.md` (`readBuiltInSkillNames`, Proposal R7.5).
 */
export type RoleName = string;
export type SkillMode = (typeof skillModes)[number];
export type ModelWork = (typeof modelWorks)[number];
type ModelNames = Partial<Record<ModelWork, string>>;
export type ToolVersions = Partial<Record<ToolName, string>>;

export interface SkillSetting {
  mode: SkillMode;
  /** Relative to the workspace. */
  path: string;
}

export interface NibfinConfig {
  tools: ToolVersions;
  /** Only built-in skill names, as validated against `readBuiltInSkillNames`. */
  skills: Partial<Record<RoleName, SkillSetting>>;
  /** Only the entries of the Runner's provider are used; none selects a provider. */
  models: Partial<Record<CliProvider, ModelNames>>;
}

/** Settings that were removed from the product and now make the file invalid. */
const removedKeys = new Set(["allowedDomains", "writerBackend"]);
const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const minorRelease = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

type Problems = string[];

function childPath(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function describe(value: unknown): string {
  if (Array.isArray(value)) {
    return "an array";
  }
  return value === null ? "null" : `a ${typeof value}`;
}

function objectAt(value: unknown, path: string, problems: Problems) {
  if (isRecord(value)) {
    return value;
  }
  problems.push(`${path}: expected an object, got ${describe(value)}`);
  return undefined;
}

function checkKeys(
  object: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
  problems: Problems,
): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      const note = path === "$" && removedKeys.has(key) ? " (removed from Nibfin)" : "";
      problems.push(`${childPath(path, key)}: unknown key${note}`);
    }
  }
}

/** An exact `x.y.z` release; Go also takes `x.y`. */
export function isVersion(tool: ToolName, value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  return release.test(value) || (tool === "go" && minorRelease.test(value));
}

function readTools(value: unknown, problems: Problems): ToolVersions {
  const tools: ToolVersions = {};
  const object = objectAt(value, "$.tools", problems);
  if (object === undefined) {
    return tools;
  }
  checkKeys(object, "$.tools", toolNames, problems);
  for (const tool of toolNames.filter((name) => Object.hasOwn(object, name))) {
    const version = object[tool];
    if (isVersion(tool, version)) {
      tools[tool] = version;
    } else {
      const expected = tool === "go" ? '"x.y.z" or "x.y"' : '"x.y.z"';
      const got = JSON.stringify(version);
      problems.push(`$.tools.${tool}: expected a version ${expected}, got ${got}`);
    }
  }
  return tools;
}

function readSkill(value: unknown, path: string, problems: Problems) {
  const object = objectAt(value, path, problems);
  if (object === undefined) {
    return undefined;
  }
  checkKeys(object, path, ["mode", "path"], problems);
  const { mode, path: file } = object;
  const validMode = skillModes.find((name) => name === mode);
  if (validMode === undefined) {
    problems.push(`${path}.mode: expected "extend" or "override"`);
  }
  if (typeof file !== "string") {
    problems.push(`${path}.path: expected a string`);
  }
  if (validMode === undefined || typeof file !== "string") {
    return undefined;
  }
  return { mode: validMode, path: file };
}

function readSkills(
  value: unknown,
  skillNames: readonly string[],
  problems: Problems,
): NibfinConfig["skills"] {
  const skills: NibfinConfig["skills"] = {};
  const object = objectAt(value, "$.skills", problems);
  if (object === undefined) {
    return skills;
  }
  for (const key of Object.keys(object).filter((key) => !skillNames.includes(key))) {
    const known = skillNames.join(", ");
    problems.push(
      `${childPath("$.skills", key)}: unknown skill; the skills are ${known}`,
    );
  }
  for (const role of skillNames.filter((name) => Object.hasOwn(object, name))) {
    const skill = readSkill(object[role], `$.skills.${role}`, problems);
    if (skill !== undefined) {
      skills[role] = skill;
    }
  }
  return skills;
}

function readModelNames(value: unknown, path: string, problems: Problems): ModelNames {
  const names: ModelNames = {};
  const object = objectAt(value, path, problems);
  if (object === undefined) {
    return names;
  }
  checkKeys(object, path, modelWorks, problems);
  for (const work of modelWorks.filter((name) => Object.hasOwn(object, name))) {
    const model = object[work];
    if (typeof model === "string" && modelPattern.test(model)) {
      names[work] = model;
    } else {
      const got = JSON.stringify(model);
      problems.push(`${path}.${work}: expected a model name, got ${got}`);
    }
  }
  return names;
}

function readModels(value: unknown, problems: Problems): NibfinConfig["models"] {
  const models: NibfinConfig["models"] = {};
  const object = objectAt(value, "$.models", problems);
  if (object === undefined) {
    return models;
  }
  checkKeys(object, "$.models", providers, problems);
  for (const provider of providers.filter((name) => Object.hasOwn(object, name))) {
    const path = `$.models.${provider}`;
    models[provider] = readModelNames(object[provider], path, problems);
  }
  return models;
}

/** The keys the top level may have. */
const topKeys = ["tools", "skills", "models", offlineRequeueKey];

/**
 * Validates `.nibfin.json` text; every problem is listed with its JSON path. The
 * `skills` keys must be among `skillNames`, the built-in skills.
 * `offlineRequeueMinutes` is allowed but neither checked nor returned: only the
 * Nibfin Worker uses it, and an invalid value means its default there (Proposal
 * R7.14), so it rejects no Job.
 */
export function parseNibfinConfig(
  text: string,
  skillNames: readonly string[],
): NibfinConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = `${configFileName} is not valid JSON: ${messageOf(error)}`;
    throw new ConfigError("CONFIG_INVALID", message, error);
  }
  const problems: Problems = [];
  const config: NibfinConfig = { tools: {}, skills: {}, models: {} };
  const root = objectAt(value, "$", problems);
  if (root !== undefined) {
    checkKeys(root, "$", topKeys, problems);
    if (Object.hasOwn(root, "tools")) {
      config.tools = readTools(root.tools, problems);
    }
    if (Object.hasOwn(root, "skills")) {
      config.skills = readSkills(root.skills, skillNames, problems);
    }
    if (Object.hasOwn(root, "models")) {
      config.models = readModels(root.models, problems);
    }
  }
  if (problems.length > 0) {
    const list = problems.map((problem) => `- ${problem}`).join("\n");
    throw new ConfigError("CONFIG_INVALID", `${configFileName} is invalid:\n${list}`);
  }
  return config;
}

/**
 * Reads the workspace's `.nibfin.json`. A missing file gives the defaults: no tools,
 * the built-in skills and no models. The file must resolve to a regular file inside
 * the workspace. The skill names it accepts are discovered from `options.builtInDir`
 * (Core's own `skills/` by default).
 */
export async function readNibfinConfig(
  workspace: string,
  options: { builtInDir?: string } = {},
): Promise<NibfinConfig> {
  const root = await realpath(workspace);
  const found = await resolveWorkspaceFile(root, configFileName);
  if (found === undefined) {
    return { tools: {}, skills: {}, models: {} };
  }
  if (!("path" in found)) {
    const message = `${configFileName} ${found.reason}`;
    throw new ConfigError("CONFIG_INVALID", message, found.cause);
  }
  const text = await readFile(found.path, "utf8");
  return parseNibfinConfig(text, await readBuiltInSkillNames(options.builtInDir));
}
