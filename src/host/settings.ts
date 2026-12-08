// The settings and the host key nibfin-host reads once when it starts (gh-nibfin
// writes both; a change needs a restart, Proposal R6.26). Every file nibfin-host
// keeps lives under `NIBFIN_HOST_DIR`, an absolute host path mounted into its
// container at the same path, so the paths it hands to Podman are valid on the host.
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { modelPattern } from "../agent/provider.ts";
import { HostError } from "./errors.ts";

/** The providers a slot may run (R8.26); only these settings choose one (R4.17). */
export const providers = ["claude", "codex", "scripted"] as const;
export type Provider = (typeof providers)[number];

export interface ProviderSettings {
  name: Provider;
  slots: number;
  /** `NIBFIN_MODEL` for this host's slots of the provider (R6.26). */
  model?: string;
}

/** The job container's limits (R6.2); `enabled: false` leaves them out (R6.3). */
export interface Limits {
  enabled: boolean;
  memory: string;
  memoryHigh: string;
  pids: number;
  cpus: string;
}

export interface HostSettings {
  /** `NIBFIN_HOST_DIR`. */
  dir: string;
  /** The Worker's origin, always `https:`. */
  worker: string;
  /** The GitHub user id this instance runs for (R5.75). */
  user: number;
  /**
   * Divides the hosts of one user on one machine: a named host's job containers are
   * its own (R8.30). It grants nothing and is never sent to the Worker.
   */
  instance?: string;
  name: string;
  /** The Nibfin image, by digest or by tag. */
  image: string;
  /** In the file's order, which is the order `hello` sends (R4.19). */
  providers: ProviderSettings[];
  limits: Limits;
  /**
   * How many verification stages run here at once, apart from the providers' slots
   * (R5.94).
   */
  verificationSlots: number;
}

export const defaultLimits: Limits = {
  enabled: true,
  memory: "3g",
  memoryHigh: "2560m",
  pids: 4096,
  cpus: "4",
};

const maxSlots = 64;
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const imagePattern = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/;
const sizePattern = /^[0-9]+[bkmg]?$/;
const cpusPattern = /^[0-9]+(\.[0-9]+)?$/;

/** A malformed settings field, named without its value. */
function invalid(field: string, what: string): HostError {
  return new HostError(
    "HOST_SETTINGS_INVALID",
    `settings.json: ${field} ${what}; fix it with gh nibfin and restart nibfin-host`,
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, field: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw invalid(field, "is missing or malformed");
  }
  return value;
}

function workerOrigin(value: unknown): string {
  let url: URL;
  try {
    url = new URL(text(value, "worker", /^https:\/\//));
  } catch {
    throw invalid("worker", "is not an https URL");
  }
  if (url.username !== "" || url.password !== "" || url.pathname !== "/" ||
    url.search !== "" || url.hash !== "") {
    throw invalid("worker", "must be the Worker's https origin only");
  }
  return url.origin;
}

function providerList(value: unknown): ProviderSettings[] {
  if (!isObject(value)) {
    throw invalid("providers", "is not an object");
  }
  return Object.entries(value).map(([name, entry]) => {
    const field = `providers.${name}`;
    if (!(providers as readonly string[]).includes(name)) {
      throw invalid("providers", `names a provider other than ${providers.join(", ")}`);
    }
    if (!isObject(entry)) {
      throw invalid(field, "is not an object");
    }
    const { slots, model } = entry;
    if (!Number.isInteger(slots) || (slots as number) < 0 ||
      (slots as number) > maxSlots) {
      throw invalid(`${field}.slots`, `is not an integer from 0 to ${maxSlots}`);
    }
    const settings: ProviderSettings = { name: name as Provider, slots: slots as number };
    if (model !== undefined) {
      settings.model = text(model, `${field}.model`, modelPattern);
    }
    return settings;
  });
}

function limitsOf(value: unknown): Limits {
  if (value === undefined) {
    return { ...defaultLimits };
  }
  if (!isObject(value)) {
    throw invalid("limits", "is not an object");
  }
  const { enabled, memory, memoryHigh, pids, cpus } = value;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw invalid("limits.enabled", "is not a boolean");
  }
  if (pids !== undefined && !(Number.isSafeInteger(pids) && (pids as number) > 0)) {
    throw invalid("limits.pids", "is not a positive integer");
  }
  const size = (entry: unknown, field: string, fallback: string) =>
    entry === undefined ? fallback : text(entry, field, sizePattern);
  return {
    enabled: enabled ?? defaultLimits.enabled,
    memory: size(memory, "limits.memory", defaultLimits.memory),
    memoryHigh: size(memoryHigh, "limits.memoryHigh", defaultLimits.memoryHigh),
    pids: (pids as number | undefined) ?? defaultLimits.pids,
    cpus:
      cpus === undefined ? defaultLimits.cpus : text(cpus, "limits.cpus", cpusPattern),
  };
}

function verificationSlotsOf(value: unknown): number {
  if (value === undefined) {
    return 1;
  }
  if (!Number.isInteger(value) || (value as number) < 0 ||
    (value as number) > maxSlots) {
    throw invalid("verificationSlots", `is not an integer from 0 to ${maxSlots}`);
  }
  return value as number;
}

/** The settings in `settings.json` text, read from `dir`. */
export function parseSettings(dir: string, json: string): HostSettings {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw invalid("the file", "is not JSON");
  }
  if (!isObject(value)) {
    throw invalid("the file", "is not a JSON object");
  }
  const { user } = value;
  if (!Number.isSafeInteger(user) || (user as number) < 1) {
    throw invalid("user", "is not a GitHub user id");
  }
  const settings: HostSettings = {
    dir,
    worker: workerOrigin(value.worker),
    user: user as number,
    name: text(value.name, "name", namePattern),
    image: text(value.image, "image", imagePattern),
    providers: providerList(value.providers),
    limits: limitsOf(value.limits),
    verificationSlots: verificationSlotsOf(value.verificationSlots),
  };
  if (value.instance !== undefined) {
    settings.instance = text(value.instance, "instance", namePattern);
  }
  return settings;
}

/** `NIBFIN_HOST_DIR`, which must be an absolute path. */
export function hostDir(env: NodeJS.ProcessEnv): string {
  const dir = env.NIBFIN_HOST_DIR;
  if (dir === undefined || !isAbsolute(dir)) {
    throw new HostError(
      "HOST_SETTINGS_INVALID",
      "NIBFIN_HOST_DIR must be the absolute path of nibfin-host's directory",
    );
  }
  return dir;
}

/** Reads `settings.json` from `dir`. */
export async function readSettings(dir: string): Promise<HostSettings> {
  let json: string;
  try {
    json = await readFile(join(dir, "settings.json"), "utf8");
  } catch (error) {
    throw new HostError(
      "HOST_SETTINGS_INVALID",
      "settings.json cannot be read; set the host up again with gh nibfin runner add",
      error,
    );
  }
  return parseSettings(dir, json);
}

/**
 * Reads the host key (`host-key`, written by `runner add`) into memory. It never
 * enters an environment, an argument or a log; a missing or empty file is
 * `HOST_KEY_INVALID`.
 */
export async function readHostKey(dir: string): Promise<string> {
  let key = "";
  try {
    key = (await readFile(join(dir, "host-key"), "utf8")).trim();
  } catch {
    // Reported below like an empty key.
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new HostError(
      "HOST_KEY_INVALID",
      "host-key is missing or malformed; register the host again with " +
        "gh nibfin runner add",
    );
  }
  return key;
}
