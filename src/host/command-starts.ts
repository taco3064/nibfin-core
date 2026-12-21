// The start files of the commands the host's owner sends from MCP: the host's runner
// writes `commands/<id>.started.json` when it starts a command, and nibfin-host reports
// that time to the Worker that sent it (README.md, "Commands from MCP"), so that a
// running command does not look unanswered. Also what the command file passes share.
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { LogLine } from "../github/retry.ts";
import { describeFailure } from "../stages/pending.ts";
import { isCommandId, type Runner, startTimeOf } from "../worker/command.ts";
import { type HostSettings, isHosting } from "./settings.ts";
import type { WorkerApi } from "./worker-api.ts";

export const startSuffix = ".started.json";

/** The text of `path`, or undefined when there is no such file. */
export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Runs `pass` one at a time. A call while one runs gets a single next one, which sees
 * every file there is by then.
 */
export function oneAtATime(pass: () => Promise<void>): () => Promise<void> {
  let last: Promise<void> = Promise.resolve();
  let waiting = false;
  return () => {
    if (!waiting) {
      waiting = true;
      last = last.then(async () => {
        waiting = false;
        await pass();
      });
    }
    return last;
  };
}

/**
 * The runner to declare to the Workers. It reports its starts only while one connection
 * takes commands: the runner works through the requests of all connections in one line,
 * and no installation sees the commands of another, so none could tell a waiting command
 * from an unanswered one.
 */
export function declaredRunner(
  settings: HostSettings,
  runner: Runner | undefined,
): Runner | undefined {
  const takers = settings.connections.filter(({ id }) => !isHosting(settings, id));
  return runner === undefined || takers.length === 1
    ? runner
    : { version: runner.version };
}

/** What a start pass needs of the host's commands. */
export interface StartFiles {
  /** The commands directory. */
  dir: string;
  /** Each connection's Worker by its connection id. */
  workers: ReadonlyMap<string | null, WorkerApi>;
  log: LogLine;
}

/** The answers after which a report is not made again. */
const settled = (status: number) =>
  status < 300 || [400, 401, 403, 404].includes(status);

async function reportOne(
  { dir, workers, log }: StartFiles,
  id: string,
  finished: boolean,
): Promise<void> {
  const path = join(dir, `${id}${startSuffix}`);
  const request = await readText(join(dir, `${id}.json`));
  if (request === undefined) {
    await rm(path, { force: true });
    return;
  }
  // The result is what matters now; its delivery removes the start file.
  const text = finished ? undefined : await readText(path);
  if (text === undefined) {
    return;
  }
  const { started_at } = (parsed(text) ?? {}) as { started_at?: unknown };
  if (startTimeOf(started_at) === undefined) {
    log(`Deleted the start file of ${id}: it holds no start time`);
    await rm(path, { force: true });
    return;
  }
  const { connection } = (parsed(request) ?? {}) as { connection?: string | null };
  const worker = workers.get(connection as string | null);
  if (worker === undefined) {
    log(`No connection of this host takes the start of ${id}`);
    return;
  }
  const route = `/hosts/commands/${id}/started`;
  const { status } = await worker.call("POST", route, { started_at });
  if (status >= 300) {
    log(`The Worker answered ${status} to the start of ${id}`);
  }
  if (settled(status)) {
    await rm(path, { force: true });
  }
}

/** Reports every start among the files `names` of the commands directory. */
export async function reportStarts(
  files: StartFiles,
  names: readonly string[],
): Promise<void> {
  for (const name of names) {
    const id = name.slice(0, -startSuffix.length);
    if (!name.endsWith(startSuffix) || !isCommandId(id)) {
      continue;
    }
    try {
      await reportOne(files, id, names.includes(`${id}.result.json`));
    } catch (error) {
      files.log(`Could not report the start of ${id}: ${describeFailure(error)}`);
    }
  }
}
