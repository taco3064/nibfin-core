// The commands a host's owner sends to that host from MCP (Proposal R14.15): the Worker
// keeps a record of each for 24 hours (R2.12), sends it to the host and stores the
// result the host posts. The records are part of the installation's data, so removing
// the installation deletes them. The Durable Object (`service.ts`) checks who asks.
import type { DurableObjectStorage } from "cloudflare:workers";
import {
  type Command,
  commandOf,
  commandResultOf,
  maxResultBytes,
} from "./command.ts";
import { attachmentOf } from "./host-messages.ts";
import type { HostSockets } from "./host-sockets.ts";
import { hostName, type HostRecord } from "./hosts.ts";
import { json, log, readBody, WorkerError } from "./http.ts";
import { commandKey, commandPrefix, hostKey } from "./keys.ts";

/** How long a record is kept. */
const retentionMs = 24 * 60 * 60 * 1000;

export interface CommandRecord extends Command {
  id: string;
  /** `<user id>:<name>` of the host. */
  host: string;
  name: string;
  userId: number;
  /** Set when the provider to remove was the only one the host declared. */
  lastProvider: boolean;
  createdAt: number;
  doneAt?: number;
  state: "pending" | "done" | "failed";
  result?: object;
}

/**
 * The records of the last 24 hours by their keys. Older ones are deleted here, as no
 * timer does it (R1.15).
 */
async function currentCommands(
  storage: DurableObjectStorage,
  now: number,
): Promise<Map<string, CommandRecord>> {
  const records = await storage.list<CommandRecord>({ prefix: commandPrefix });
  for (const [key, record] of records) {
    if (record.createdAt + retentionMs <= now) {
      records.delete(key);
      await storage.delete(key);
    }
  }
  return records;
}

function notFound(): WorkerError {
  const message = "No such command; command records are kept 24 hours";
  return new WorkerError(404, "COMMAND_NOT_FOUND", message);
}

function invalid(): WorkerError {
  return new WorkerError(400, "COMMAND_INVALID", "No such command, value or mode");
}

/** What to run on the machine instead (R14.14, R5.103). */
function terminalCommand({ command, value }: Command): string {
  switch (command) {
    case "upgrade":
      return "gh extension upgrade nibfin && gh nibfin upgrade";
    case "jobs":
      return `gh nibfin station add <provider> --jobs ${value}`;
    case "remove_provider":
      return `gh nibfin station remove ${value}`;
    case "serve_installation":
      return "run `gh nibfin init` in a repository of installation " +
        `${value} on that host`;
  }
}

/**
 * The counted sockets of `host` that declared a runner. A host registered with a code
 * has none that count here: its machine belongs to its operator, while its record's
 * user is the code's creator (R5.99, R5.100).
 */
async function runnerSockets(hostSockets: HostSockets, host: HostRecord | undefined) {
  if (host === undefined || host.code === true) {
    return [];
  }
  // First, so that a silent socket is dropped before it is looked at.
  await hostSockets.connected();
  return hostSockets.counted(host.id).flatMap((socket) => {
    const attachment = attachmentOf(socket);
    return attachment?.runner === undefined ? [] : [{ socket, attachment }];
  });
}

/**
 * `POST /hosts/{user_id}/{name}/commands` of the user `user`: records the command and
 * sends it to that user's own connected host with a runner. For any other host nothing
 * is stored or sent, and the answer names the command to run in a terminal.
 */
export async function issueCommand(
  storage: DurableObjectStorage,
  hostSockets: HostSockets,
  now: number,
  user: { id: number },
  host: { userId: string; name: string },
  request: Request,
): Promise<Response> {
  const body = await readBody(request);
  await currentCommands(storage, now);
  const command = commandOf(body.command, body.value, body.mode);
  if (command === undefined) {
    throw invalid();
  }
  const name = hostName(host.name);
  const record = host.userId === String(user.id)
    ? await storage.get<HostRecord>(hostKey(`${user.id}:${name}`))
    : undefined;
  const sockets = await runnerSockets(hostSockets, record);
  if (record === undefined || sockets.length === 0) {
    const reason = "Only your own connected host with a runner takes commands from " +
      "here; run the command in a terminal on that host";
    return json(200, {
      state: "run_on_host",
      reason,
      command: terminalCommand(command),
    });
  }
  const providers = sockets[0].attachment.station?.providers ?? [];
  const removes = command.command === "remove_provider";
  if (removes && !providers.includes(command.value as string)) {
    throw invalid();
  }
  const id = crypto.randomUUID();
  const stored: CommandRecord = {
    id,
    host: record.id,
    name,
    userId: user.id,
    ...command,
    lastProvider: removes && providers.length === 1,
    createdAt: now,
    state: "pending",
  };
  await storage.put(commandKey(id), stored);
  for (const { socket } of sockets) {
    try {
      socket.send(JSON.stringify({ type: "command", id, ...command }));
    } catch {
      log("COMMAND_SEND_FAILED", { id });
    }
  }
  log("COMMAND_SENT", { id, command: command.command, host: name });
  return json(201, {
    id,
    state: "pending",
    host: name,
    ...command,
    created_at: new Date(now).toISOString(),
  });
}

/** `GET /commands/{id}`: the record, for the user who issued it only. */
export async function commandAnswer(
  storage: DurableObjectStorage,
  now: number,
  user: { id: number },
  id: string,
): Promise<Response> {
  const record = (await currentCommands(storage, now)).get(commandKey(id));
  if (record?.userId !== user.id) {
    throw notFound();
  }
  const { name, command, value, mode, state, createdAt, doneAt, result } = record;
  return json(200, {
    id,
    host: name,
    command,
    value,
    mode,
    state,
    created_at: new Date(createdAt).toISOString(),
    done_at: doneAt === undefined ? undefined : new Date(doneAt).toISOString(),
    result,
  });
}

/**
 * `POST /hosts/commands/{id}/done` of the host `host`: stores the runner's result of a
 * pending command. A repeated post changes nothing.
 */
export async function finishCommand(
  storage: DurableObjectStorage,
  now: number,
  host: HostRecord,
  id: string,
  request: Request,
): Promise<Response> {
  if (host.code === true) {
    const message = "A host registered with a code may not use this endpoint";
    throw new WorkerError(403, "HOST_NOT_ALLOWED", message);
  }
  const records = await currentCommands(storage, now);
  // Room for the largest result and the object around it.
  const body = await readBody(request, 2 * maxResultBytes).catch(() => undefined);
  const result = commandResultOf(body?.result);
  if (result === undefined) {
    const message = "A result is a JSON object of at most 64 KiB with a state";
    throw new WorkerError(400, "COMMAND_RESULT_INVALID", message);
  }
  const record = records.get(commandKey(id));
  if (record?.host !== host.id) {
    throw notFound();
  }
  if (record.state === "pending") {
    const done: CommandRecord = { ...record, state: "done", doneAt: now, result };
    await storage.put(commandKey(id), done);
    log("COMMAND_DONE", { id });
  }
  return json(200, { state: "done" });
}

/**
 * Ends the pending commands of a host that is revoked. When the host revoked its own
 * key while removing its last provider, that revoke is the read-back that the provider
 * is gone (R5.32). Nothing else can finish any more.
 */
export async function settleCommands(
  storage: DurableObjectStorage,
  now: number,
  hostId: string,
  bySelf: boolean,
): Promise<void> {
  for (const [key, record] of await currentCommands(storage, now)) {
    if (record.host !== hostId || record.state !== "pending") {
      continue;
    }
    const removed = bySelf && record.lastProvider && record.mode === "apply";
    const settled: CommandRecord = {
      ...record,
      doneAt: now,
      ...(removed
        ? { state: "done", result: { state: "host_revoked" } }
        : { state: "failed", result: { state: "failed", code: "HOST_REVOKED" } }),
    };
    await storage.put(key, settled);
  }
}
