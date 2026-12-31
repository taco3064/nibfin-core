// The Nibfin Worker's bookkeeping of its hosts' WebSockets: which hosts are connected,
// which sockets went silent, since when a host is offline and what is sent to a host.
// All of it is read from the sockets' attachments and storage, so nothing is kept in
// memory between events.
import type { DurableObjectState, HostSocket } from "cloudflare:workers";
import { aliveLimitMs } from "./alive.ts";
import {
  type Attachment,
  attachmentOf,
  closeQuietly,
  declaredCounts,
  jobMessage,
} from "./host-messages.ts";
import type { HostRecord } from "./hosts.ts";
import { log } from "./http.ts";
import { hostKey, jobKey, jobPrefix } from "./keys.ts";
import { type HostView, isStarted, type Job } from "./queue.ts";
import type { WaitingNotice } from "./waiting-notices.ts";

/** The close code for a silent socket; a host that is alive after all dials again. */
const silentCode = 4002;

export class HostSockets {
  private readonly ctx: DurableObjectState;
  private readonly now: () => number;

  constructor(ctx: DurableObjectState, now: () => number) {
    this.ctx = ctx;
    this.now = now;
  }

  private attached(tag?: string): Array<{ socket: HostSocket; attachment: Attachment }> {
    return this.ctx.getWebSockets(tag).flatMap((socket) => {
      const attachment = attachmentOf(socket);
      return attachment === undefined ? [] : [{ socket, attachment }];
    });
  }

  /**
   * Whether a socket that said `hello` gives no evidence that its host is alive. A host
   * that sends signs of life is silent once the last one, or its `hello`, is older than
   * the limit. A `hello` without a time was taken by earlier Worker code, so nothing
   * tells how old it is: the socket counts as silent, and a live host dials again. A
   * host of an earlier version, which sends no signs, counts until its socket closes.
   */
  isSilent(socket: HostSocket, { helloAt, alive }: Attachment): boolean {
    if (helloAt === undefined) {
      return true;
    }
    if (alive !== true) {
      return false;
    }
    const sign = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
    return this.now() - Math.max(helloAt, sign) > aliveLimitMs;
  }

  /**
   * When a socket that said `hello` last showed that its host is alive: the later of
   * the `hello` and the last sign, or now when the `hello` has no time.
   */
  lastLife(socket: HostSocket, { helloAt }: Attachment): number {
    if (helloAt === undefined) {
      return this.now();
    }
    const sign = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
    return Math.max(helloAt, sign);
  }

  /** Records `since` on the host's started jobs that have no offline time yet. */
  async markOffline(hostId: string, since: number): Promise<void> {
    const jobs = await this.ctx.storage.list<Job>({ prefix: jobPrefix });
    for (const job of jobs.values()) {
      if (job.host === hostId && isStarted(job) && job.offlineSince === undefined) {
        await this.ctx.storage.put(jobKey(job.id), { ...job, offlineSince: since });
      }
    }
  }

  /**
   * Stops counting a silent socket and closes it. The slots go first, because a closed
   * socket can stay listed and a late sign must not make it count again. The close makes
   * a host that is alive after all dial again, and its `hello` moves the queue on;
   * signs of life alone would never reach the Worker's code.
   */
  private dropSilent(socket: HostSocket, { hostId, userId }: Attachment): void {
    const attachment: Attachment = { hostId, userId };
    socket.serializeAttachment(attachment);
    closeQuietly(socket, silentCode, "HOST_SILENT");
    log("HOST_SILENT", { host: hostId });
  }

  /**
   * The hosts that said `hello` on an open socket, are still registered and are not
   * silent; a silent socket found here is dropped, and a host left without a counted
   * socket is recorded as offline since that socket's last sign of life, which the drop
   * would otherwise lose. Dispatch, `/live` and `/status` all use this one check, so
   * they cannot disagree. A socket the Worker has just closed
   * (for example on revoke) can stay in `getWebSockets()` until its close handshake
   * ends, so a host whose record is gone is left out. Whether a host is hosted, and
   * the list of a limited station, come from its record, never from the socket.
   */
  async connected(): Promise<HostView[]> {
    // Only the records of the hosts on the sockets, not of every registered host.
    const ids = new Set(this.attached().flatMap(({ attachment }) =>
      attachment.slots === undefined ? [] : [attachment.hostId]));
    const registered = new Map(await Promise.all([...ids].map(async (id) =>
      [id, await this.ctx.storage.get<HostRecord>(hostKey(id))] as const)));
    const hosts = new Map<string, HostView>();
    const lost = new Map<string, number>();
    for (const { socket, attachment } of this.attached()) {
      const { hostId: id, userId, slots } = attachment;
      const record = registered.get(id);
      if (slots === undefined || record === undefined) {
        continue;
      }
      if (this.isSilent(socket, attachment)) {
        lost.set(id, Math.max(lost.get(id) ?? 0, this.lastLife(socket, attachment)));
        this.dropSilent(socket, attachment);
      } else {
        const { repos } = record;
        const kind = repos !== undefined
          ? { repos }
          : record.code === true ? { hosted: true as const } : {};
        const { verification, verifyOnly, waitingJobs, whole } = attachment;
        const only = verifyOnly === true ? { verifyOnly } : {};
        const waits = waitingJobs === undefined ? {} : { waitingJobs };
        const counts = declaredCounts(slots, attachment.station);
        const all = whole === undefined ? {} : { whole };
        hosts.set(id,
          { id, userId, ...counts, verification, ...kind, ...only, ...waits, ...all });
      }
    }
    for (const [id, since] of lost) {
      if (!hosts.has(id)) {
        await this.markOffline(id, since);
      }
    }
    return [...hosts.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Sends `job` on its host's sockets. A send that fails is left to the host's next
   * `hello`, which replays every job started on it (R4.56).
   */
  send(socket: HostSocket, job: Job): void {
    try {
      socket.send(jobMessage(job));
    } catch {
      log("JOB_SEND_FAILED", { id: job.id });
    }
  }

  /**
   * Tells a host to stop the job it ran under `id`. The notice stays stored until the
   * host acks that id, so a send that fails is left to its next `hello`.
   */
  sendStop(socket: HostSocket, id: string): void {
    try {
      socket.send(JSON.stringify({ type: "stop", id }));
    } catch {
      log("STOP_SEND_FAILED", { id });
    }
  }

  closeHost(hostId: string, code: number, reason: string, keep?: HostSocket) {
    for (const socket of this.ctx.getWebSockets(hostId)) {
      if (socket !== keep) {
        closeQuietly(socket, code, reason);
      }
    }
  }

  /**
   * Stops the host's sockets counting for good and closes them, as when its key is
   * replaced by one that may do more. A closed socket can stay listed and still send
   * messages, so the whole attachment is cleared: a late `hello` on it finds none and
   * closes the socket again. Nothing is awaited.
   */
  release(hostId: string): void {
    for (const socket of this.ctx.getWebSockets(hostId)) {
      socket.serializeAttachment(null);
      closeQuietly(socket, 4001, "HOST_KEY_REPLACED");
    }
  }

  /** The ids of the connected hosts (see `connected`). */
  async onlineIds(): Promise<Set<string>> {
    return new Set((await this.connected()).map((host) => host.id));
  }

  /** The host's sockets that said `hello` and still count. */
  counted(hostId: string): HostSocket[] {
    return this.attached(hostId)
      .filter(({ attachment }) => attachment.slots !== undefined)
      .map(({ socket }) => socket);
  }

  /** Tells each of the host's counted sockets to stop the job it ran under `id`. */
  stop(hostId: string, id: string): void {
    for (const socket of this.counted(hostId)) {
      this.sendStop(socket, id);
    }
  }

  /** Whether any counted socket may be owed a notice of waiting jobs. */
  wantsNotices(): boolean {
    return this.attached().some(({ attachment }) =>
      attachment.slots !== undefined && attachment.takesNotices !== false);
  }

  /**
   * Sends each counted socket its host's notice of waiting jobs, when it differs from
   * the last one sent there. There is no `await` between reading a socket's attachment
   * and storing it again, so nothing else can be overwritten.
   */
  notify(noticeOf: (hostId: string) => WaitingNotice | undefined): void {
    for (const { socket, attachment } of this.attached()) {
      const { hostId, slots, takesNotices, notified } = attachment;
      const notice = noticeOf(hostId);
      if (
        slots === undefined || takesNotices === false || notice === undefined ||
        (notified?.agent === notice.agent &&
          notified.verification === notice.verification)
      ) {
        continue;
      }
      try {
        socket.send(JSON.stringify({ type: "waiting", ...notice }));
      } catch {
        log("WAITING_SEND_FAILED", { host: hostId });
        continue;
      }
      socket.serializeAttachment({ ...attachment, notified: notice });
    }
  }

  sendTo(hostId: string, job: Job): void {
    for (const socket of this.counted(hostId)) {
      this.send(socket, job);
    }
  }
}
