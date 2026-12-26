// Hides the Claude login from everything an agent job runs. Claude Code starts in its
// own view of the container, built by the image's guard scripts (image/login-guard),
// where no symbolic link is followed; commands run in the job's normal view with the
// login folder covered. Core builds each run's input here: the settings that keep a
// repository from redirecting the CLI, a copy of `.claude.json` without trust marks,
// the owner's certificates, the MCP servers and the root skills that need a link. This
// does not make a complete security boundary; README "Login protection" lists what it
// leaves open.
import { constants, type Dirent } from "node:fs";
import {
  lstat, open, readdir, readFile, readlink, realpath,
} from "node:fs/promises";
import { delimiter, join, sep } from "node:path";
import { readSettings } from "./claude-settings.ts";
import { AgentError } from "./errors.ts";
import { readOptionalFile } from "./fs.ts";
import { guardedMcpServers } from "./guarded-mcp.ts";
import { isRecord, type JsonRecord, parseJsonRecord } from "./json.ts";
import { ownerHelpers } from "./owner-helpers.ts";
import { type ProcessRequest, runCaptured } from "./process.ts";
import { resolveCommand } from "./resolve-command.ts";

/** Where the image holds the guard scripts, and where a run mounts its own files. */
export interface GuardPaths {
  /** The guard scripts, their lists and the unchanged copy of the loader. */
  dir: string;
  /** The mount points of a run. */
  var: string;
}

export const imageGuardPaths: GuardPaths = {
  dir: "/usr/lib/nibfin-guard",
  var: "/var/lib/nibfin-guard",
};

/** How one of the guard's scripts starts: the copied loader, then the copied bash. */
export function loaderArguments(paths: GuardPaths): { command: string; args: string[] } {
  const system = join(paths.dir, "system");
  const libraries = ["x86_64-linux-gnu", "aarch64-linux-gnu"]
    .map((arch) => join(system, "lib", arch))
    .join(":");
  const command = join(system, "ld.so");
  const bash = join(system, "bin", "bash");
  const args = ["--inhibit-cache", "--library-path", libraries, bash, "-p"];
  return { command, args };
}

export interface GuardRunInput {
  workspace: string;
  /** The CLI's config home on the login volume. */
  home: string;
  /** The environment of the role's CLI run, with its tool `PATH` entries. */
  env: NodeJS.ProcessEnv;
  /** One line of the Job log. */
  log(line: string): void;
}

/** The protection of one CLI run. */
export interface GuardedRun {
  /** Throws `AGENT_LOGIN_PROTECTION_FAILED` when the protection cannot start. */
  check(request: ProcessRequest, lookupPath: string | undefined): Promise<void>;
  /**
   * The request that starts `request`'s command inside the protected view. A bare
   * command name is looked up in `lookupPath`.
   */
  wrap(
    request: ProcessRequest,
    lookupPath: string | undefined,
  ): Promise<ProcessRequest>;
}

export interface LoginGuard {
  prepare(input: GuardRunInput): Promise<GuardedRun>;
}

/** The settings keys that name a program Claude Code runs itself. */
const helperSettings = [
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
  "otelHeadersHelper",
  "proxyAuthHelper",
  "customHeadersHelper",
];

/** Without a value these would fall back to files in the user's home. */
const nullWhenUnset = new Set([
  "ANTHROPIC_CONFIG_DIR", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE",
]);

/** Variables that name a file Claude Code reads for a connection. */
const certificateFiles = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "AWS_CA_BUNDLE",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
];

/** The names of a list file of the guard: one per line, `#` lines are comments. */
async function readNames(file: string): Promise<string[]> {
  const text = await readFile(file, "utf8");
  return text.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
}

function stringsOf(record: JsonRecord): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

/** The `env` of a settings file as Claude Code reads it: numbers and booleans too. */
function envOf(value: unknown): Record<string, string> {
  const entries = isRecord(value) ? Object.entries(value) : [];
  return Object.fromEntries(entries
    .filter(([, entry]) => ["string", "number", "boolean"].includes(typeof entry))
    .map(([name, entry]) => [name, String(entry)]));
}

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}${sep}`);
}

async function realPathOf(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/** The names in `folder`, sorted; none when it is not a folder. */
async function namesIn(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).sort();
  } catch {
    return [];
  }
}

/**
 * The certificates in `file`, read from the file that was opened, so a link changed
 * meanwhile cannot swap in another one. Nothing is taken from a file that lies in the
 * login folder and outside `named`, or that holds no certificate.
 */
async function certificateIn(
  file: string,
  named: string,
  login: string,
): Promise<{ real: string; text: string } | undefined> {
  let handle;
  try {
    // Non-blocking, so a pipe cannot hold the Job.
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      return undefined;
    }
    const real = await readlink(`/proc/self/fd/${handle.fd}`);
    if (isInside(real, login) && !isInside(real, named)) {
      return undefined;
    }
    const text = await handle.readFile("utf8");
    return text.includes("-----BEGIN ") ? { real, text } : undefined;
  } finally {
    await handle.close();
  }
}

/**
 * The owner's certificate folders hold links, which Claude Code's view does not
 * follow, so their certificates and the owner's certificate file become one bundle.
 */
async function certificateBundle(
  folders: string,
  file: string,
  login: string,
): Promise<string> {
  const found = new Map<string, string>();
  const add = async (path: string, named: string) => {
    const certificate = await certificateIn(path, named, login);
    if (certificate !== undefined) {
      found.set(certificate.real, certificate.text.replace(/\n*$/, "\n"));
    }
  };
  if (file !== "") {
    await add(file, (await realPathOf(file)) ?? file);
  }
  for (const folder of folders.split(delimiter).filter((entry) => entry !== "")) {
    const named = await realPathOf(folder);
    if (named === undefined) {
      continue;
    }
    for (const name of await namesIn(named)) {
      await add(join(named, name), named);
    }
  }
  return [...found.values()].join("");
}

/** The variables that name certificate authorities a command's programs read. */
const authorityFiles = ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "AWS_CA_BUNDLE"];

/**
 * The owner's certificate authorities that lie in the login folder, which is covered
 * for commands: each as its source and the path commands find it at, NUL-terminated.
 * A file that holds a private key stays covered.
 */
async function commandCertificates(
  values: Record<string, string>,
  login: string,
): Promise<string> {
  const binds = new Map<string, string>();
  const add = async (path: string) => {
    const named = (await realPathOf(path)) ?? path;
    const certificate = await certificateIn(path, named, login);
    if (certificate === undefined || certificate.text.includes("PRIVATE KEY")) {
      return;
    }
    for (const target of [path, certificate.real]) {
      if (isInside(target, login)) {
        binds.set(target, certificate.real);
      }
    }
  };
  for (const name of authorityFiles) {
    if (values[name]) {
      await add(values[name]);
    }
  }
  const folders = values.SSL_CERT_DIR.split(delimiter).filter((entry) => entry !== "");
  for (const folder of folders) {
    for (const name of await namesIn(folder)) {
      await add(join(folder, name));
    }
  }
  return [...binds].map(([target, source]) => `${source}\0${target}\0`).join("");
}

/**
 * The run's fixed variables: the owner's own value from the login's `settings.json`,
 * else the one the job inherited, else nothing.
 */
function fixedVariables(
  names: readonly string[],
  owner: Record<string, string>,
  inherited: NodeJS.ProcessEnv,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of names) {
    const value = owner[name] ?? inherited[name] ?? "";
    values[name] = value === "" && nullWhenUnset.has(name) ? "/dev/null" : value;
  }
  return values;
}

/** Replaces each certificate file by its real path, which holds no link. */
async function resolveCertificates(
  values: Record<string, string>,
  login: string,
): Promise<void> {
  for (const name of certificateFiles) {
    const value = values[name];
    const real = value ? await realPathOf(value) : undefined;
    if (real !== undefined && (!isInside(real, login) || isInside(value, login))) {
      values[name] = real;
    }
  }
}

/**
 * The login's `.claude.json` without any workspace trust mark: a trusted workspace
 * lets Claude Code start repository programs outside the commands' view. An older
 * login keeps the same content in `.config.json`, which Claude Code then reads.
 */
export async function untrustedClaudeJson(home: string): Promise<string> {
  const older = join(home, ".config.json");
  const file = (await realPathOf(older)) === undefined
    ? join(home, ".claude.json")
    : older;
  const invalid = () => {
    const message = `${file} cannot be read as a JSON object`;
    return new AgentError("AGENT_CONFIG_INVALID", message, {});
  };
  let text: string | undefined;
  try {
    text = await readOptionalFile(file);
  } catch {
    throw invalid();
  }
  // No parse error is kept: it would quote the file, which holds the account.
  const config = parseJsonRecord(text ?? "{}");
  if (config === undefined) {
    throw invalid();
  }
  const projects = isRecord(config.projects) ? Object.values(config.projects) : [];
  for (const entry of [config, ...projects.filter(isRecord)]) {
    for (const key of Object.keys(entry)) {
      if (key.startsWith("hasTrustDialog")) {
        delete entry[key];
      }
    }
  }
  return JSON.stringify(config);
}

async function isLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The root skills Claude Code cannot load because of a link: every skill behind a
 * linked `.claude` or `.claude/skills`, a linked skill folder and a folder with a
 * linked `SKILL.md`. Only names and links are read.
 */
export async function linkedRootSkills(workspace: string): Promise<string[]> {
  const folder = join(workspace, ".claude", "skills");
  const behindLink =
    (await isLink(join(workspace, ".claude"))) || (await isLink(folder));
  let entries: Dirent[];
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    const linked = entry.isSymbolicLink() ||
      (entry.isDirectory() &&
        (behindLink || (await isLink(join(folder, entry.name, "SKILL.md")))));
    if (linked) {
      names.push(entry.name);
    }
  }
  return names.sort();
}

interface RunFiles {
  /** The `--settings` file of the run. */
  settings: JsonRecord;
  /** The variables the guard scripts need before Claude Code applies the settings. */
  env: Record<string, string>;
  certificates: string | undefined;
  /** The `--mcp-config` file of the run. */
  mcpConfig: string;
  /** The file the run's helper settings run. */
  helpers: string;
  /** What commands get bound back into the covered login folder. */
  binds: string;
  /** The `--disallowedTools` rules of the run. */
  denied: string[];
}

/**
 * The image's managed rules again, as the run's own. Settings that an organization
 * delivers from its server replace the image's managed file, except `env`, so the run
 * must not depend on it. The rules go on the command line, which also holds when such
 * a policy allows managed permission rules only.
 */
async function ownRules(
  paths: GuardPaths,
  home: string,
  owner: JsonRecord,
): Promise<{ settings: JsonRecord; denied: string[] }> {
  const managed = await readSettings(join(paths.dir, "managed-settings.json"));
  const permissions = isRecord(managed.permissions) ? managed.permissions : {};
  const denied = Array.isArray(permissions.deny) ? permissions.deny.map(String) : [];
  if (denied.length === 0) {
    throw protectionFailed("The image's managed settings deny nothing.");
  }
  // The plugins the owner installed: without the managed marketplace list their
  // language servers would start again, outside the commands' view.
  const file = join(home, "plugins", "installed_plugins.json");
  const installed = (await readSettings(file)).plugins;
  const plugins = [installed, owner.enabledPlugins]
    .flatMap((value) => (isRecord(value) ? Object.keys(value) : []));
  const settings = {
    disableAllHooks: true,
    autoMemoryEnabled: false,
    enabledPlugins: Object.fromEntries(plugins.map((name) => [name, false])),
  };
  return { settings, denied };
}

async function runSettings(
  paths: GuardPaths,
  input: GuardRunInput,
  claudeJson: string,
): Promise<RunFiles> {
  const { home, env, workspace } = input;
  const owner = await readSettings(join(home, "settings.json"));
  const ownerEnv = envOf(owner.env);
  // The image build lists the region variables the installed CLI knows.
  const names = [
    ...(await readNames(join(paths.dir, "fixed-variables"))),
    ...(await readNames(join(paths.dir, "region-variables"))),
  ];
  const values = fixedVariables(names, ownerEnv, env);
  const login = await realpath(home);
  // Before the values are resolved: commands get some as the owner wrote them.
  const written = await commandCertificates(values, login);
  await resolveCertificates(values, login);
  const resolved = await commandCertificates(values, login);
  const commandPath = ownerEnv.PATH ?? env.PATH ?? "";
  // The guard's programs come first; everything else on the job's `PATH` cannot
  // execute in Claude Code's view. Claude Code writes this `PATH` into its shell
  // snapshot, and commands, which see the guard's folder empty, then find their own.
  const own: Record<string, string> = {
    PATH: [join(paths.dir, "bin"), commandPath]
      .filter((entry) => entry !== "")
      .join(delimiter),
    NIBFIN_GUARD_PATH: commandPath,
  };
  // Vertex would read a key file commands can write in the home. Naming no home keeps
  // the other sources, which `/dev/null` as the key file would not.
  if (values.CLAUDE_CODE_USE_VERTEX && !values.GOOGLE_APPLICATION_CREDENTIALS) {
    own.HOME = "/dev/null";
    own.NIBFIN_GUARD_HOME = ownerEnv.HOME ?? env.HOME ?? "";
  }
  let certificates: string | undefined;
  const folders = values.SSL_CERT_DIR;
  if (folders) {
    certificates = await certificateBundle(folders, values.SSL_CERT_FILE, login);
    // Commands follow the owner's links, so they keep the owner's own values.
    own.NIBFIN_GUARD_SSL_CERT_DIR = folders;
    own.NIBFIN_GUARD_SSL_CERT_FILE = values.SSL_CERT_FILE;
    values.SSL_CERT_DIR = "";
    values.SSL_CERT_FILE = join(paths.var, "private", "ca.pem");
  }
  const mcp = await guardedMcpServers({
    workspace,
    claudeJson,
    owner,
    credentials: await readNames(join(paths.dir, "credential-variables")),
  });
  mcp.notes.forEach((note) => input.log(note));
  const rules = await ownRules(paths, home, owner);
  const helpers = ownerHelpers(
    helperSettings,
    stringsOf(owner),
    // The owner's helpers are theirs to trust, and keep the job's home.
    { ...env, ...ownerEnv, ...values, ...own, HOME: ownerEnv.HOME ?? env.HOME,
      CLAUDE_CONFIG_DIR: home },
    join(paths.var, "private", "helpers"),
  );
  const settings = {
    ...rules.settings,
    ...helpers.settings,
    sandbox: { enabled: false },
    env: {
      ...values,
      ...own,
      CLAUDE_CONFIG_DIR: home,
      // Where the login is kept. Empty would not mean unset, so it names the folder.
      CLAUDE_SECURESTORAGE_CONFIG_DIR:
        ownerEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? home,
    },
  };
  const { denied } = rules;
  const mcpConfig = mcp.config;
  const binds = written + resolved;
  return {
    settings, env: own, certificates, mcpConfig, helpers: helpers.script, binds, denied,
  };
}

/** How much of the output of a failed start its error keeps. */
export const checkOutputLimit = 4000;

function protectionFailed(detail: string, cause?: unknown): AgentError {
  const message =
    "The protection of the Claude login could not start, so no agent ran. " +
    detail.slice(-checkOutputLimit);
  return new AgentError("AGENT_LOGIN_PROTECTION_FAILED", message, { cause });
}

/**
 * The guard of the image. The linked skills are listed once per workspace, at the
 * first run of the Job, so a link an agent adds later never loads.
 */
export function createLoginGuard(paths: GuardPaths = imageGuardPaths): LoginGuard {
  const skillLists = new Map<string, readonly string[]>();
  const loader = loaderArguments(paths);
  const prepare = async (input: GuardRunInput): Promise<GuardedRun> => {
    const skills =
      skillLists.get(input.workspace) ?? (await linkedRootSkills(input.workspace));
    skillLists.set(input.workspace, skills);
    const claudeJson = await untrustedClaudeJson(input.home);
    const files = await runSettings(paths, input, claudeJson);
    const inputs = [
      JSON.stringify(files.settings),
      claudeJson,
      files.mcpConfig,
      files.helpers,
      files.binds,
      ...(files.certificates === undefined ? [] : [files.certificates]),
    ];
    const addDir = skills.length === 0
      ? []
      : ["--add-dir", join(paths.var, "skills")];
    const start = async (
      request: ProcessRequest,
      lookupPath: string | undefined,
      mode: readonly string[],
    ): Promise<ProcessRequest> => {
      const cli = await resolveCommand(request.command, request.cwd, lookupPath);
      const args = [
        ...loader.args,
        join(paths.dir, "run"),
        ...mode,
        ...(files.certificates === undefined ? [] : ["--certificates"]),
        ...skills.flatMap((name) => ["--skill", name]),
        "--",
        cli.command,
        ...cli.args,
        ...addDir,
        // Root options: `claude auth status` accepts them only before the subcommand.
        "--mcp-config",
        join(paths.var, "private", "mcp.json"),
        "--strict-mcp-config",
        "--disallowedTools",
        ...files.denied,
        "--settings",
        join(paths.var, "private", "settings.json"),
      ];
      return {
        ...request,
        command: { command: loader.command, args },
        env: { ...request.env, ...files.env },
        inputs,
      };
    };
    return {
      wrap: (request, lookupPath) => start(request, lookupPath, []),
      check: async (request, lookupPath) => {
        const checked = await start(request, lookupPath, ["--check"]);
        let result;
        try {
          result = await runCaptured({ ...checked, args: [] });
        } catch (error) {
          throw protectionFailed(String(error), error);
        }
        if (result.status.exitCode !== 0) {
          throw protectionFailed(`${result.stdout}${result.stderr}`);
        }
      },
    };
  };
  return { prepare };
}

export const defaultLoginGuard: LoginGuard = createLoginGuard();
