// The places every connection of one host shares: the station's concurrent jobs, one
// count for all providers, and the verification places (Proposal R5.79, R5.94, R5.97).
// A job takes one place of its kind. When none is free, or its connection already holds
// as many as its limit (R5.98), it waits here in arrival order across connections. The
// pool also says how many places of each kind a connection's Worker is to be told, so
// that no Worker sends work into a place another connection holds. It keeps nothing on
// disk: after a restart, each Worker's replay sends its jobs again.

/** The kind of an agent job's place, whatever its provider. */
export const agentKind = "agent";
/** The kind of a verification place. */
export const verificationKind = "verification";

/** One connection's job: `owner` is the connection's id, `""` for the default one. */
interface Claim {
  owner: string;
  id: string;
  kind: string;
}

interface Waiter extends Claim {
  start(): void;
}

const keyOf = (owner: string, id: string) => `${owner}/${id}`;

export class SlotPool {
  readonly #totals: ReadonlyMap<string, number>;
  readonly #limits: ReadonlyMap<string, number>;
  readonly #held = new Map<string, Claim>();
  /** In arrival order. */
  #waiting: Waiter[] = [];
  /** Called after every change of what is held or waiting. */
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

  #fits({ owner, kind }: Claim): boolean {
    return this.#busy(kind) < this.#total(kind) && this.#room(owner) > 0;
  }

  /**
   * Asks for a place for a new job. `true`: the job holds one, or the host has none
   * of its kind at all, so there is nothing to wait for. `false`: it waits, and `start`
   * is called once it holds one. A job that can start passes no earlier one: a
   * waiting job that could take a free place would have taken it already.
   */
  request(owner: string, id: string, kind: string, start: () => void): boolean {
    if (this.#total(kind) === 0) {
      return true;
    }
    const claim = { owner, id, kind };
    const free = this.#fits(claim);
    if (free) {
      this.#held.set(keyOf(owner, id), claim);
    } else {
      this.#waiting.push({ ...claim, start });
    }
    this.onChange();
    return free;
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
    this.onChange();
  }

  #drop(owner: string, id: string): void {
    this.#waiting = this.#waiting.filter(
      (waiter) => waiter.owner !== owner || waiter.id !== id);
  }

  /**
   * Takes a job out, held or waiting, and starts the oldest waiting jobs that now fit.
   * A job the pool does not know changes nothing.
   */
  release(owner: string, id: string): void {
    const before = this.#waiting.length;
    this.#drop(owner, id);
    if (!this.#held.delete(keyOf(owner, id)) && before === this.#waiting.length) {
      return;
    }
    const started: Waiter[] = [];
    this.#waiting = this.#waiting.filter((waiter) => {
      if (!this.#fits(waiter)) {
        return true;
      }
      this.#held.set(keyOf(waiter.owner, waiter.id), waiter);
      started.push(waiter);
      return false;
    });
    for (const waiter of started) {
      waiter.start();
    }
    this.onChange();
  }

  /**
   * The places of `kind` to declare to `owner`'s Worker, which counts only its own jobs:
   * those jobs, waiting ones included, plus what is still free for it, never more than
   * the total. With one connection and no limit this is always the total.
   */
  declared(owner: string, kind: string): number {
    const own = [...this.#held.values(), ...this.#waiting].filter(
      (claim) => claim.owner === owner && claim.kind === kind).length;
    const free = Math.min(this.#total(kind) - this.#busy(kind), this.#room(owner));
    return Math.min(this.#total(kind), own + Math.max(0, free));
  }
}
