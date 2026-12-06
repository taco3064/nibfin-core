// Each job's log on the host, `logs/<id>.log`, which failure comments point at by job
// id (Proposal R4.59) and `nibfin host log` prints: the host's own step lines, the
// error output of its git and Podman children, then the container's output (R1.14).
// Every write masks the job's token (R3.49).
import { closeSync, openSync, writeSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ByteSink } from "../agent/process.ts";
import { redactToken } from "../stages/git.ts";

/** How long a job log is kept; older ones are removed when a job starts. */
export const logRetentionMs = 7 * 24 * 60 * 60 * 1000;

export function logPath(dir: string, id: string): string {
  return join(dir, "logs", `${id}.log`);
}

export class JobLog {
  readonly path: string;
  readonly #fd: number;
  readonly #now: () => number;
  readonly #secrets: string[] = [];
  #closed = false;

  constructor(path: string, now: () => number) {
    this.path = path;
    this.#now = now;
    this.#fd = openSync(path, "a", 0o600);
  }

  /** Masks `secret` in every later write. */
  mask(secret: string): void {
    this.#secrets.push(secret);
  }

  /** `text` with every masked secret removed, as the log writes it. */
  redact(text: string): string {
    return this.#secrets.reduce((result, secret) => redactToken(result, secret), text);
  }

  /** Writes `text` masked; a write after `close` (a late child chunk) is dropped. */
  #write(text: string): void {
    if (!this.#closed) {
      writeSync(this.#fd, this.redact(text));
    }
  }

  /** One host step line. */
  line(text: string): void {
    const at = new Date(this.#now()).toISOString();
    this.#write(`[nibfin-host ${at}] ${text}\n`);
  }

  /** A sink for a child's output, masked. */
  readonly sink: ByteSink = {
    write: (chunk) => this.#write(Buffer.from(chunk).toString("utf8")),
  };

  close(): void {
    this.#closed = true;
    closeSync(this.#fd);
  }
}

/** Removes job logs last written more than `logRetentionMs` before `now`. */
export async function pruneLogs(logs: string, now: number): Promise<void> {
  for (const name of await readdir(logs)) {
    const path = join(logs, name);
    if (name.endsWith(".log") && (await stat(path)).mtimeMs < now - logRetentionMs) {
      await unlink(path);
    }
  }
}
