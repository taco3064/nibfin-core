// The places every connection of one host shares: the station's concurrent jobs, one
// count for all providers, and the verification places (Proposal R5.79, R5.94, R5.97).
// A job takes one place of its kind. When none is free, or its connection already holds
// as many as its limit (R5.98), it waits here in arrival order across connections. The
// pool also says how many places of each kind a connection's Worker is to be told, so
// that no Worker sends work into a place another connection holds.
//
// A job that still waits in its Worker's queue is unknown to the pool, so the Worker
// says for which kinds one waits. Each such kind is a turn in the same line: a free
// place that reaches it is kept for its connection, so that the others cannot take
// every place that frees. The pool keeps nothing on disk: after a restart, each
// Worker's replay sends its jobs again, followed by what waits.

/** The kind of an agent job's place, whatever its provider. */
export const agentKind = "agent";
/** The kind of a verification place. */
export const verificationKind = "verification";

/** A place one connection holds or wants: `owner` is its id, `""` for the default one. */
interface Seat {
  owner: string;
  kind: string;
}

/** One connection's job. */
interface Claim extends Seat {
  id: string;
}

/** A job on the host that waits for a place. */
interface Waiter extends Claim {
  start(): void;
}

/** A job of this kind waits in the connection's Worker; it holds no job of its own. */
interface Turn extends Seat {
  id?: undefined;
}

type Entry = Waiter | Turn;

const isJob = (entry: Entry): entry is Waiter => entry.id !== undefined;

const keyOf = (owner: string, id: string) => `${owner}/${id}`;

export class SlotPool {
  readonly #totals: ReadonlyMap<string, number>;
  readonly #limits: ReadonlyMap<string, number>;
  readonly #held = new Map<string, Claim>();
  /**
   * Waiting jobs and turns in the order the host learned of them. A connection has at
   * most one turn of each kind, behind all of its own waiting jobs of that kind.
   */
  #line: Entry[] = [];
  /** Called after every change of what is held, waiting or a turn. */
  onChange: () => void = () => undefined;

  /** `totals` are the places per kind, `limits` the `slotLimit` per owner. */
  constructor(
    totals: ReadonlyMap<string, number>,
    limits: ReadonlyMap<string, number>,
  ) {
    this.#totals = totals;
    this.#limits = limits;
  }

  #total(kind: string): number {
    return this.#totals.get(kind) ?? 0;
  }

  #busy(kind: string): number {
    return [...this.#held.values()].filter((claim) => claim.kind === kind).length;
  }

  /** How many more places, of any kind, `owner` may take before its limit. */
  #room(owner: string): number {
    const held = [...this.#held.values()].filter((claim) => claim.owner === owner);
    return (this.#limits.get(owner) ?? Infinity) - held.length;
  }

  /** How many places of `kind` no job holds. */
  #free(kind: string): number {
    return this.#total(kind) - this.#busy(kind);
  }

  #turnAt(owner: string, kind: string): number {
    return this.#line.findIndex(
      (entry) => !isJob(entry) && entry.owner === owner && entry.kind === kind);
  }

  /**
   * Whether `entry` can have a place beside the ones `kept` for turns ahead of it: one
   * of its kind is free and its connection is under its limit.
   */
  #open({ owner, kind }: Seat, kept: readonly Turn[]): boolean {
    const ahead = kept.filter((turn) => turn.kind === kind).length;
    return this.#free(kind) > ahead && this.#room(owner) > 0;
  }

  /** The turns that keep a free place now. Changes nothing. */
  #kept(): Turn[] {
    const kept: Turn[] = [];
    for (const entry of this.#line) {
      if (!isJob(entry) && this.#open(entry, kept)) {
        kept.push(entry);
      }
    }
    return kept;
  }

  /**
   * Walks the line in order: a job that fits takes its place, and a turn that fits
   * keeps a free place from everything behind it. An entry whose connection is at its
   * limit is passed over. A turn counts against no limit. A job that starts can take
   * its connection to its limit and so free a place that an earlier turn of it kept,
   * so the walk repeats until nothing more starts. Returns the jobs that took a place.
   */
  #walk(): Waiter[] {
    const started: Waiter[] = [];
    let before: number;
    do {
      before = started.length;
      const kept: Turn[] = [];
      this.#line = this.#line.filter((entry) => {
        if (!this.#open(entry, kept)) {
          return true;
        }
        if (!isJob(entry)) {
          kept.push(entry);
          return true;
        }
        this.#held.set(keyOf(entry.owner, entry.id), entry);
        started.push(entry);
        return false;
      });
    } while (started.length > before);
    return started;
  }

  /** Starts the waiting jobs that now fit, except `asked`, whose caller starts it. */
  #settle(asked?: Waiter): void {
    for (const waiter of this.#walk()) {
      if (waiter !== asked) {
        waiter.start();
      }
    }
    this.onChange();
  }

  /**
   * Asks for a place for a new job. `true`: the job holds one, or the host has none
   * of its kind at all, so there is nothing to wait for. `false`: it waits, and `start`
   * is called once it holds one. It takes the position of its connection's turn of the
   * kind, if there is one, and the turn moves to the end of the line.
   */
  request(owner: string, id: string, kind: string, start: () => void): boolean {
    if (this.#total(kind) === 0) {
      return true;
    }
    const waiter = { owner, id, kind, start };
    const at = this.#turnAt(owner, kind);
    if (at < 0) {
      this.#line.push(waiter);
    } else {
      this.#line.push(...this.#line.splice(at, 1, waiter));
    }
    this.#settle(waiter);
    return this.#held.has(keyOf(owner, id));
  }

  /**
   * Gives a job that has already started its place, even past the total or its
   * connection's limit: its container runs or has run, so only new starts wait.
   */
  claim(owner: string, id: string, kind: string): void {
    if (this.#total(kind) === 0) {
      return;
    }
    this.#drop(owner, id);
    this.#held.set(keyOf(owner, id), { owner, id, kind });
    this.#settle();
  }

  #drop(owner: string, id: string): void {
    this.#line = this.#line.filter(
      (entry) => entry.owner !== owner || entry.id !== id);
  }

  /**
   * Takes a job out, held or waiting, and starts the oldest waiting jobs that now fit.
   * A job the pool does not know changes nothing.
   */
  release(owner: string, id: string): void {
    const before = this.#line.length;
    this.#drop(owner, id);
    if (!this.#held.delete(keyOf(owner, id)) && before === this.#line.length) {
      return;
    }
    this.#settle();
  }

  /**
   * Replaces the kinds for which a job waits in `owner`'s Worker. A new kind gets a
   * turn at the end of the line, a kind already named keeps its position, and a kind no
   * longer named loses its turn. A kind the station has no place of is ignored.
   */
  setWaiting(owner: string, kinds: readonly string[]): void {
    const wanted = new Set(kinds.filter((kind) => this.#total(kind) > 0));
    const line = this.#line.filter(
      (entry) => isJob(entry) || entry.owner !== owner || wanted.has(entry.kind));
    let changed = line.length !== this.#line.length;
    this.#line = line;
    for (const kind of wanted) {
      if (this.#turnAt(owner, kind) < 0) {
        this.#line.push({ owner, kind });
        changed = true;
      }
    }
    if (changed) {
      this.#settle();
    }
  }

  /**
   * The ids of `owner`'s jobs that wait for a place, of both kinds, in the order of the
   * line. A turn is no job, so it is not among them.
   */
  waiting(owner: string): string[] {
    return this.#line.filter(isJob)
      .filter((waiter) => waiter.owner === owner)
      .map(({ id }) => id);
  }

  /**
   * The places of `kind` to declare to `owner`'s Worker, which counts only its own jobs:
   * those jobs, waiting ones included, plus what is still free for it and not kept for
   * another connection's turn, never more than the total. With one connection and no
   * limit this is always the total.
   */
  declared(owner: string, kind: string): number {
    const own = [...this.#held.values(), ...this.#line.filter(isJob)].filter(
      (claim) => claim.owner === owner && claim.kind === kind).length;
    const others = this.#kept().filter(
      (turn) => turn.kind === kind && turn.owner !== owner).length;
    const free = Math.min(this.#free(kind) - others, this.#room(owner));
    return Math.min(this.#total(kind), own + Math.max(0, free));
  }
}
