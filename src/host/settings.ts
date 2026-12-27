// The settings and the host keys nibfin-host reads once when it starts (gh-nibfin
// writes them; a change needs a restart, Proposal R6.26). The one later read is the
// image cleanup before an agent job, which reads `settings.json` again only to keep the
// image it names. Every file nibfin-host keeps lives under `NIBFIN_HOST_DIR`, an
// absolute host path mounted into its container at the same path, so the paths it
// hands to Podman are valid on the host.
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { modelPattern } from "../agent/provider.ts";
import { HostError } from "./errors.ts";

/** The providers a slot may run (R8.26); only these settings choose one (R4.17). */
export const providers = ["claude", "scripted"] as const;
export type Provider = (typeof providers)[number];

export interface ProviderSettings {
  name: Provider;
  /** `NIBFIN_MODEL` for this station's jobs of the provider (R6.26). */
  model?: string;
}

/**
 * The user's systemd slice that holds the station's resource budget (R6.2): its unit
 * name, which `podman run` takes as its cgroup parent, and its full cgroup path, under
 * which a build gets a leaf cgroup of its own (a build takes cgroupfs paths).
 */
export interface Cgroup {
  slice: string;
  path: string;
}

/**
 * One App installation this host serves through its Worker. The default connection (the
 * top-level `worker`, `installation` and `user`) has no `id` and is the station
 * owner's. A named one, an entry of `connections`, has a `kind`: `own` is a further
 * installation of the owner's, which takes every job like the default connection;
 * `hosting` serves a customer and keeps its files, tool cache and builds apart. It
 * takes verification stages, and the customer's other jobs only when its Worker says
 * that the station is limited to repositories (Proposal R5.100, R5.102).
 */
export interface ConnectionSettings {
  id?: string;
  /** Set for every named connection, and only for those. */
  kind?: "own" | "hosting";
  /** The Worker's origin, always `https:`. */
  worker: string;
  /** The Nibfin App installation the host's registration at that Worker belongs to. */
  installation: number;
  /** The GitHub user id the host's registration at that Worker belongs to. */
  user: number;
  /** How many places, of any kind, its jobs may hold at once (R5.98). */
  slotLimit?: number;
}

export interface HostSettings {
  /** `NIBFIN_HOST_DIR`. */
  dir: string;
  /** The default connection first, when there is one, then the named ones. */
  connections: ConnectionSettings[];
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
  /**
   * How many agent jobs run here at once, one count for all providers (R5.79). 0 comes
   * from the old form of the file, or from a new-form file whose only provider was
   * the unsupported `codex`.
   */
  slots: number;
  /** In the file's order, which is the order `hello` sends. */
  providers: ProviderSettings[];
  /**
   * Set when the file still had a `codex` entry, which is skipped without being read
   * (R5.107); the service logs it once.
   */
  skippedCodex?: true;
  /** Absent where the platform has no resource budget to put containers in (R6.3). */
  cgroup?: Cgroup;
  /** Whether per-container process limits and CPU weights may be set. */
  containerLimits: boolean;
  /** What one agent job is expected to need, checked before it runs (R6.3). */
  jobMemory: string;
  /**
   * How many verification stages run here at once, apart from the concurrent jobs
   * (R5.94).
   */
  verificationSlots: number;
}

/** The old form's memory limit per container, which its memory check required. */
const oldFormMemory = "3g";
const defaultJobMemory = "2g";

const maxSlots = 64;
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const imagePattern = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/;
const sizePattern = /^[0-9]+[bkmg]?$/;
const cpusPattern = /^[0-9]+(\.[0-9]+)?$/;
const slicePattern = /^[A-Za-z0-9:_.-]+\.slice$/;
const cgroupPathPattern = /^(\/[A-Za-z0-9:_.@-]+)+$/;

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

function workerOrigin(value: unknown, field: string): string {
  let url: URL;
  try {
    url = new URL(text(value, field, /^https:\/\//));
  } catch {
    throw invalid(field, "is not an https URL");
  }
  if (url.username !== "" || url.password !== "" || url.pathname !== "/" ||
    url.search !== "" || url.hash !== "") {
    throw invalid(field, "must be the Worker's https origin only");
  }
  return url.origin;
}

function userId(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw invalid(field, "is not a GitHub user id");
  }
  return value as number;
}

function installationId(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw invalid(field, "is not a GitHub App installation id");
  }
  return value as number;
}

function slotLimitOf(value: unknown, field: string): { slotLimit?: number } {
  if (value === undefined) {
    return {};
  }
  if (!Number.isInteger(value) || (value as number) < 1 ||
    (value as number) > maxSlots) {
    throw invalid(field, `is not an integer from 1 to ${maxSlots}`);
  }
  return { slotLimit: value as number };
}

/**
 * A named connection's kind, `hosting` when the file names none, and its user. An
 * `own` one must belong to the station's user, so that a customer's installation marked
 * `own` by mistake never gets the owner's login or tool cache.
 */
function kindAndUser(
  value: Record<string, unknown>,
  field: string,
  owner: number,
): Required<Pick<ConnectionSettings, "kind" | "user">> {
  const kind = value.kind === undefined ? "hosting" : value.kind;
  if (kind !== "own" && kind !== "hosting") {
    throw invalid(`${field}.kind`, "is not own or hosting");
  }
  const user = userId(value.user, `${field}.user`);
  if (kind === "own" && user !== owner) {
    throw invalid(`${field}.user`, "of an own connection is not the station's user");
  }
  return { kind, user };
}

function namedConnection(
  value: unknown,
  index: number,
  owner: number,
): ConnectionSettings {
  const field = `connections[${index}]`;
  if (!isObject(value)) {
    throw invalid(field, "is not an object");
  }
  return {
    id: text(value.id, `${field}.id`, namePattern),
    worker: workerOrigin(value.worker, `${field}.worker`),
    installation: installationId(value.installation, `${field}.installation`),
    ...kindAndUser(value, field, owner),
    ...slotLimitOf(value.slotLimit, `${field}.slotLimit`),
  };
}

/**
 * The default connection, if the file names a `worker` or no other connection, then
 * the entries of `connections`. Ids differ even without case, as they name
 * directories, and no two connections share both a Worker and an installation.
 */
function connectionList(
  value: Record<string, unknown>,
  user: number,
): ConnectionSettings[] {
  const entries = value.connections === undefined ? [] : value.connections;
  if (!Array.isArray(entries)) {
    throw invalid("connections", "is not a list");
  }
  const named = entries.map((entry, index) => namedConnection(entry, index, user));
  const limit = slotLimitOf(value.slotLimit, "slotLimit");
  const list = value.worker === undefined && named.length > 0
    ? named
    : [
        {
          worker: workerOrigin(value.worker, "worker"),
          installation: installationId(value.installation, "installation"),
          user,
          ...limit,
        },
        ...named,
      ];
  const ids = named.map(({ id }) => id!.toLowerCase());
  if (new Set(ids).size !== ids.length) {
    throw invalid("connections", "uses an id twice");
  }
  const served = list.map((one) => `${one.worker} ${one.installation}`);
  if (new Set(served).size !== list.length) {
    throw invalid("connections", "names a Worker and installation twice");
  }
  return list;
}

/** A provider of the file; `slots` is the old form's count for it. */
type ProviderEntry = ProviderSettings & { slots: number };

/**
 * The providers in the file's order. The old form needs each one's `slots`; the new
 * form ignores it, but a value that is there must still be valid. A `codex` entry
 * is left out unread and reported in `skippedCodex` (R5.107).
 */
function providerList(
  value: unknown,
  oldForm: boolean,
): { list: ProviderEntry[]; skippedCodex: boolean } {
  if (!isObject(value)) {
    throw invalid("providers", "is not an object");
  }
  const entries = Object.entries(value);
  const kept = entries.filter(([name]) => name !== "codex");
  const list = kept.map(([name, entry]) => {
    const field = `providers.${name}`;
    if (!(providers as readonly string[]).includes(name)) {
      throw invalid("providers", `names a provider other than ${providers.join(", ")}`);
    }
    if (!isObject(entry)) {
      throw invalid(field, "is not an object");
    }
    const { slots = oldForm ? null : 0, model } = entry;
    if (!Number.isInteger(slots) || (slots as number) < 0 ||
      (slots as number) > maxSlots) {
      throw invalid(`${field}.slots`, `is not an integer from 0 to ${maxSlots}`);
    }
    const settings: ProviderEntry = { name: name as Provider, slots: slots as number };
    if (model !== undefined) {
      settings.model = text(model, `${field}.model`, modelPattern);
    }
    return settings;
  });
  return { list, skippedCodex: kept.length !== entries.length };
}

const withoutSlots = ({ name, model }: ProviderEntry): ProviderSettings =>
  model === undefined ? { name } : { name, model };

/** The fields of `HostSettings` that the two forms of the file write differently. */
type Resources = Pick<
  HostSettings,
  "slots" | "providers" | "cgroup" | "containerLimits" | "jobMemory" | "skippedCodex"
>;

/**
 * What the old form's `limits` still decides: whether containers get limits of their
 * own, and the memory its check requires. The whole block is validated as before.
 */
function oldLimits(value: unknown): Pick<Resources, "containerLimits" | "jobMemory"> {
  if (value === undefined) {
    return { containerLimits: true, jobMemory: oldFormMemory };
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
  if (memoryHigh !== undefined) {
    text(memoryHigh, "limits.memoryHigh", sizePattern);
  }
  if (cpus !== undefined) {
    text(cpus, "limits.cpus", cpusPattern);
  }
  return {
    containerLimits: enabled ?? true,
    jobMemory: memory === undefined
      ? oldFormMemory
      : text(memory, "limits.memory", sizePattern),
  };
}

/**
 * The old form, with a count of slots for each provider, read until the release after
 * the switch (R5.105): the shared count is their sum, at most 64, a provider with 0 is
 * left out and there is no resource budget.
 */
function oldResources(value: Record<string, unknown>): Resources {
  const { list, skippedCodex } = providerList(value.providers, true);
  const sum = list.reduce((total, { slots }) => total + slots, 0);
  return {
    slots: Math.min(maxSlots, sum),
    providers: list.filter(({ slots }) => slots > 0).map(withoutSlots),
    ...(skippedCodex ? { skippedCodex: true as const } : {}),
    ...oldLimits(value.limits),
  };
}

/** The resource slice; its name and path come together or not at all. */
function cgroupOf(value: Record<string, unknown>): Pick<Resources, "cgroup"> {
  const { cgroupSlice, cgroupPath } = value;
  if (cgroupSlice === undefined && cgroupPath === undefined) {
    return {};
  }
  const slice = text(cgroupSlice, "cgroupSlice", slicePattern);
  const path = text(cgroupPath, "cgroupPath", cgroupPathPattern);
  const segments = path.split("/");
  if (segments.includes("..") || segments.at(-1) !== slice) {
    throw invalid("cgroupPath", "is not the cgroup path of cgroupSlice");
  }
  return { cgroup: { slice, path } };
}

/** The new form, with one count of concurrent jobs for the station. */
function sharedResources(value: Record<string, unknown>): Resources {
  const { slots, containerLimits = true, jobMemory } = value;
  if (!Number.isInteger(slots) || (slots as number) < 1 ||
    (slots as number) > maxSlots) {
    throw invalid("slots", `is not an integer from 1 to ${maxSlots}`);
  }
  const { list, skippedCodex } = providerList(value.providers, false);
  if (list.length === 0 && !skippedCodex) {
    throw invalid("providers", "names no provider");
  }
  if (typeof containerLimits !== "boolean") {
    throw invalid("containerLimits", "is not a boolean");
  }
  return {
    slots: list.length === 0 ? 0 : (slots as number),
    providers: list.map(withoutSlots),
    ...(skippedCodex ? { skippedCodex: true as const } : {}),
    ...cgroupOf(value),
    containerLimits,
    jobMemory: jobMemory === undefined
      ? defaultJobMemory
      : text(jobMemory, "jobMemory", sizePattern),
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
  const user = userId(value.user, "user");
  const settings: HostSettings = {
    dir,
    connections: connectionList(value, user),
    user,
    name: text(value.name, "name", namePattern),
    image: text(value.image, "image", imagePattern),
    ...(value.slots === undefined ? oldResources(value) : sharedResources(value)),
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
      "settings.json cannot be read; set the station up again with " +
        "gh nibfin station add claude",
      error,
    );
  }
  return parseSettings(dir, json);
}

/**
 * Whether the connection `id` serves a customer. The default connection (no `id`) and
 * `own` ones are the station owner's; an id the settings do not list is a customer's.
 */
export function isHosting({ connections }: HostSettings, id?: string): boolean {
  return id !== undefined && connections.find((one) => one.id === id)?.kind !== "own";
}

/**
 * Where a connection's job directories and logs live, and a hosting connection's tool
 * cache: `dir` itself for the default connection, `connections/<id>` under it for a
 * named one.
 */
export function connectionDir(dir: string, id?: string): string {
  return id === undefined ? dir : join(dir, "connections", id);
}

/**
 * Reads a connection's host key into memory: `host-key` for the default connection,
 * `host-keys/<id>` for a named one. It never enters an environment, an argument or a
 * log; a missing or empty file is `HOST_KEY_INVALID`.
 */
export async function readHostKey(dir: string, id?: string): Promise<string> {
  const file = id === undefined ? "host-key" : `host-keys/${id}`;
  let key = "";
  try {
    key = (await readFile(join(dir, file), "utf8")).trim();
  } catch {
    // Reported below like an empty key.
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new HostError(
      "HOST_KEY_INVALID",
      `${file} is missing or malformed; register the station again with ` +
        "gh nibfin station add claude",
    );
  }
  return key;
}
