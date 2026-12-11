// The host side of the commands the host's owner sends from MCP (Proposal R14.15).
// nibfin-host runs none itself: it writes each as `commands/<id>.json` for the host's
// runner and posts the `commands/<id>.result.json` the runner writes back to the Worker
// that sent it (src/host/README.md, "Commands from MCP"). Posting follows events only:
// the start, a link connecting and a change in the directory (R1.15).
import { randomUUID } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LogLine } from "../github/retry.ts";
import {
  commandOf,
  type CommandResult,
  commandResultOf,
  isCommandId,
  maxResultBytes,
  type Runner,
  runnerOf,
} from "../worker/command.ts";
import { describeFailure } from "../stages/pending.ts";
import type { WorkerApi } from "./worker-api.ts";

export const commandsDir = (dir: string) => join(dir, "commands");

const resultSuffix = ".result.json";

/** The text of `path`, or undefined when there is no such file. */
async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The runner `commands/runner.json` names, or undefined when it names none. */
export async function readRunner(dir: string, log: LogLine) {
  let runner: Runner | null | undefined;
  try {
    const text = await readText(join(commandsDir(dir), "runner.json"));
    if (text === undefined) {
      return undefined;
    }
    // A file that is not JSON names no version, so it is refused like any other.
    runner = runnerOf(parsed(text) ?? {});
  } catch (error) {
    log(`Could not read commands/runner.json: ${describeFailure(error)}`);
    return undefined;
  }
  if (!runner) {
    log("Ignored an invalid commands/runner.json; no runner is declared");
    return undefined;
  }
  return runner;
}

/** The result in the runner's file, or the failure that says it is unusable. */
function resultOf(text: string): CommandResult {
  const result = Buffer.byteLength(text) <= maxResultBytes
    ? commandResultOf(parsed(text))
    : undefined;
  return result ?? { state: "failed", code: "COMMAND_RESULT_INVALID" };
}

/**
 * The command files of one host. `workers` holds each connection's Worker by its
 * connection id, `null` for the default connection.
 */
export class HostCommands {
  readonly #dir: string;
  readonly #log: LogLine;
  readonly #workers = new Map<string | null, WorkerApi>();
  /** The delivery under way, after which the next one runs. */
  #delivering: Promise<void> = Promise.resolve();
  /** Whether a delivery waits to start, which will see every file there is now. */
  #waiting = false;

  constructor(dir: string, log: LogLine) {
    this.#dir = commandsDir(dir);
    this.#log = log;
  }

  add(connection: string | null, worker: WorkerApi): void {
    this.#workers.set(connection, worker);
  }

  /**
   * Creates the directory and delivers results as the runner writes them. Where it
   * cannot be watched, such as at the inotify watch limit, this only logs and returns
   * undefined: the host still runs its jobs, and results are posted at the start and
   * when a link connects.
   */
  async watch(): Promise<FSWatcher | undefined> {
    const failed = (error: unknown) => {
      this.#log(`Could not watch the commands directory: ${describeFailure(error)}`);
    };
    try {
      await mkdir(this.#dir, { recursive: true });
      const watcher = watch(this.#dir, (_event, filename) => {
        if (!filename || filename.endsWith(resultSuffix)) {
          void this.deliver();
        }
      });
      watcher.on("error", failed);
      return watcher;
    } catch (error) {
      failed(error);
      return undefined;
    }
  }

  /**
   * A `command` message of `connection`'s Worker: written for the runner once. One that
   * is not a known command is answered as refused.
   */
  async receive(
    connection: string | null,
    message: Record<string, unknown>,
  ): Promise<void> {
    const { id } = message;
    if (!isCommandId(id)) {
      this.#log("Ignored a command without a valid id");
      return;
    }
    try {
      const command = commandOf(message.command, message.value, message.mode);
      if (command === undefined) {
        this.#log(`Refused command ${id}: COMMAND_INVALID`);
        const refused = { state: "refused", code: "COMMAND_INVALID" };
        await this.#post(connection, id, refused);
        return;
      }
      await this.#write(id, { id, ...command, connection });
    } catch (error) {
      this.#log(`Could not take command ${id}: ${describeFailure(error)}`);
    }
  }

  /** Writes `commands/<id>.json` whole, and only when there is none yet. */
  async #write(id: string, request: object): Promise<void> {
    const temporary = join(this.#dir, `${id}.${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(request));
    try {
      // Unlike a rename, a link never replaces the file of an earlier copy.
      await link(temporary, join(this.#dir, `${id}.json`));
      this.#log(`Command ${id} written for the runner`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** Posts every result that waits, one delivery at a time. */
  deliver(): Promise<void> {
    if (!this.#waiting) {
      this.#waiting = true;
      this.#delivering = this.#delivering.then(async () => {
        this.#waiting = false;
        await this.#deliverAll();
      });
    }
    return this.#delivering;
  }

  async #deliverAll(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.#dir);
    } catch (error) {
      this.#log(`Could not list the commands: ${describeFailure(error)}`);
      return;
    }
    for (const name of names) {
      const id = name.slice(0, -resultSuffix.length);
      if (!name.endsWith(resultSuffix) || !isCommandId(id)) {
        continue;
      }
      try {
        await this.#deliverOne(id);
      } catch (error) {
        this.#log(`Could not post the result of ${id}: ${describeFailure(error)}`);
      }
    }
  }

  async #deliverOne(id: string): Promise<void> {
    const request = await readText(join(this.#dir, `${id}.json`));
    // The request is deleted first, so a result alone was already delivered.
    if (request === undefined) {
      await this.#remove(id);
      return;
    }
    const result = await readFile(join(this.#dir, `${id}${resultSuffix}`), "utf8");
    const { connection } = (parsed(request) ?? {}) as { connection?: string | null };
    if (await this.#post(connection, id, resultOf(result))) {
      await this.#remove(id);
    }
  }

  /** Posts a result; whether nothing is left to deliver. */
  async #post(
    connection: string | null | undefined,
    id: string,
    result: object,
  ): Promise<boolean> {
    const worker = this.#workers.get(connection as string | null);
    if (worker === undefined) {
      this.#log(`No connection of this host takes the result of ${id}`);
      return false;
    }
    const path = `/hosts/commands/${id}/done`;
    const { status } = await worker.call("POST", path, { result });
    if (status < 300) {
      return true;
    }
    this.#log(`The Worker answered ${status} to the result of ${id}`);
    // The record is gone, or the key was revoked, which already ended the command.
    return status === 401 || status === 403 || status === 404;
  }

  async #remove(id: string): Promise<void> {
    await rm(join(this.#dir, `${id}.json`), { force: true });
    await rm(join(this.#dir, `${id}${resultSuffix}`), { force: true });
  }
}
