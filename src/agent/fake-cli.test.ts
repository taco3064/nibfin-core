// Shared test support: fake CLIs as small Node scripts in repository-local
// temporary directories. It holds no tests of its own.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ByteSink, Command } from "./process.ts";

/** Ignored by Git; see `.gitignore`. */
export const testRoot = fileURLToPath(new URL("../../.test-tmp/", import.meta.url));

export async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(testRoot, { recursive: true });
  return mkdtemp(join(testRoot, prefix));
}

/** A fresh Git repository to act as the Job workspace. */
export async function makeWorkspace(parent: string): Promise<string> {
  const workspace = await mkdtemp(join(parent, "workspace-"));
  execFileSync("git", ["init", "--quiet"], { cwd: workspace });
  return workspace;
}

export interface FakeScenario {
  stdout?: string;
  stderr?: string;
  exit?: number;
  /** Exit code of `auth status` / `login status`. */
  statusExit?: number;
  /** Written to the path after `-o`. */
  lastMessage?: string;
  /** Files written relative to the working directory. */
  files?: Record<string, string>;
  /** The environment variable whose value is recorded as `home`. */
  homeVariable?: string;
}

export interface FakeCall {
  args: string[];
  cwd: string;
  home: string | null;
  stdin: string;
  /** The contents of the file after `--output-schema` at call time, if any. */
  schema?: string | null;
}

// Each run (any call but a login-status one) takes the next scenario of the list, the
// last one again once the list is used up; a status call follows the run before it.
const script = `
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
const here = dirname(process.argv[1]);
const scenarios = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
const args = process.argv.slice(2);
const isStatus = args[1] === "status";
const counter = join(here, "runs.txt");
const runs = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
if (!isStatus) writeFileSync(counter, String(runs + 1));
const index = Math.max(0, Math.min(isStatus ? runs - 1 : runs, scenarios.length - 1));
const scenario = scenarios[index];
let stdin = "";
if (!isStatus) {
  for await (const chunk of process.stdin) stdin += chunk;
}
const home = process.env[scenario.homeVariable ?? ""] ?? null;
const call = { args, cwd: process.cwd(), home, stdin };
const s = args.indexOf("--output-schema");
if (s !== -1) {
  call.schema = existsSync(args[s + 1]) ? readFileSync(args[s + 1], "utf8") : null;
}
appendFileSync(join(here, "calls.jsonl"), JSON.stringify(call) + "\\n");
appendFileSync(join(here, "envs.jsonl"), JSON.stringify(process.env) + "\\n");
if (isStatus) process.exit(scenario.statusExit ?? 0);
for (const [path, text] of Object.entries(scenario.files ?? {})) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const o = args.indexOf("-o");
if (scenario.lastMessage !== undefined) writeFileSync(args[o + 1], scenario.lastMessage);
process.stdout.write(scenario.stdout ?? "");
process.stderr.write(scenario.stderr ?? "");
process.exitCode = scenario.exit ?? 0;
`;

export interface FakeCli {
  command: Command;
  calls(): Promise<FakeCall[]>;
  /** The environment each call saw, in call order. */
  environments(): Promise<Record<string, string>[]>;
}

async function readJsonLines<T>(file: string): Promise<T[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as T);
}

/** A fake CLI that answers each run with `scenario`, or with one of a list in turn. */
export async function createFakeCli(
  parent: string,
  scenario: FakeScenario | FakeScenario[],
): Promise<FakeCli> {
  const dir = await mkdtemp(join(parent, "fake-"));
  const scenarios = Array.isArray(scenario) ? scenario : [scenario];
  await writeFile(join(dir, "fake.mjs"), script);
  await writeFile(join(dir, "scenario.json"), JSON.stringify(scenarios));
  return {
    command: { command: process.execPath, args: [join(dir, "fake.mjs")] },
    calls: () => readJsonLines(join(dir, "calls.jsonl")),
    environments: () => readJsonLines(join(dir, "envs.jsonl")),
  };
}

/** Sets parent variables for the tests in a file; `after` restores them. */
export function withParentEnvironment(values: Record<string, string>): () => void {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  };
}

/** Fake credentials placed in the parent to prove they never reach a child. */
export const parentSecrets = {
  GITHUB_TOKEN: "fake-github-token",
  GH_TOKEN: "fake-gh-token",
};

export interface CapturedSink extends ByteSink {
  text(): string;
}

export function captureSink(): CapturedSink {
  const chunks: string[] = [];
  return {
    write: (chunk) => chunks.push(Buffer.from(chunk).toString("utf8")),
    text: () => chunks.join(""),
  };
}

export function jsonLines(...events: unknown[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("");
}
