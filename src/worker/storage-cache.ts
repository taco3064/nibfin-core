// What one instance of an installation's object has read of its storage, written
// through, so that a request reads each key or kind of keys at most once from storage
// however often its code asks (Proposal R2.15). One instance serves the object and
// every write passes through here, so the copy is never older than a write. The job
// records are history, a Proposal's sections, manifests and impacts can be large and
// pile up with its versions, and the parts of a staged import are file text: none of
// these is ever kept.
import type { DurableObjectStorage } from "cloudflare:workers";
import {
  impactPrefix,
  manifestPrefix,
  partPrefix,
  recordPrefix,
  sectionPrefix,
} from "./keys.ts";

const unkept =
  [recordPrefix, manifestPrefix, impactPrefix, sectionPrefix, partPrefix];

interface ListOptions {
  prefix?: string;
  limit?: number;
  start?: string;
  end?: string;
  reverse?: boolean;
}

/** The longest text both `a` and `b` start with. */
function commonPrefix(a: string, b: string): string {
  let length = 0;
  while (length < a.length && a[length] === b[length]) {
    length += 1;
  }
  return a.slice(0, length);
}

/** The text that every key a list of `options` can answer starts with. */
function scope({ prefix, start = "", end = "" }: ListOptions): string {
  return prefix ?? commonPrefix(start, end);
}

export function cachedStorage(storage: DurableObjectStorage): DurableObjectStorage {
  /** The values read or written; `undefined` for a key known to be missing. */
  const entries = new Map<string, unknown>();
  /** The prefixes of which every stored key is in `entries`. */
  const loaded = new Set<string>();
  /** Counts the writes, so that a read which one overtook is not kept. */
  let writes = 0;
  const covered = (text: string) => [...loaded].some((done) => text.startsWith(done));
  const history = (text: string) => unkept.some((prefix) => text.startsWith(prefix));

  const drop = () => {
    writes += 1;
    entries.clear();
    loaded.clear();
  };

  /** A failed write leaves storage unknown, so everything is read again. */
  const written = <T>(promise: Promise<T>): Promise<T> =>
    promise.catch((error: unknown) => {
      drop();
      throw error;
    });

  async function get<T>(key: string): Promise<T | undefined> {
    if (entries.has(key) || (!history(key) && covered(key))) {
      return structuredClone(entries.get(key)) as T | undefined;
    }
    const before = writes;
    const value = await storage.get<T>(key);
    if (writes === before && !history(key)) {
      entries.set(key, structuredClone(value));
    }
    return value;
  }

  function fromEntries<T>(options: ListOptions): Map<string, T> {
    const { prefix = "", start = "", end, limit = Infinity, reverse = false } = options;
    const keys = [...entries.keys()]
      .filter((key) => key.startsWith(prefix) && key >= start &&
        (end === undefined || key < end) && entries.get(key) !== undefined)
      .sort();
    if (reverse) {
      keys.reverse();
    }
    keys.splice(limit);
    return new Map(keys.map((key) => [key, structuredClone(entries.get(key)) as T]));
  }

  async function list<T>(options: ListOptions): Promise<Map<string, T>> {
    const within = scope(options);
    // A range of records shares less than their prefix with its end, so ask its start.
    if (history(options.start ?? within)) {
      return storage.list<T>(options);
    }
    if (covered(within)) {
      return fromEntries<T>(options);
    }
    const { limit, start, end, reverse } = options;
    const before = writes;
    const found = await storage.list<T>(options);
    const whole = limit === undefined && start === undefined && end === undefined &&
      reverse !== true;
    if (whole && writes === before) {
      for (const [key, value] of found) {
        entries.set(key, structuredClone(value));
      }
      loaded.add(within);
    }
    return found;
  }

  return {
    get,
    list,
    put: (key, value) => {
      writes += 1;
      if (!history(key)) {
        entries.set(key, structuredClone(value));
      }
      return written(storage.put(key, value));
    },
    delete: (key) => {
      writes += 1;
      if (!history(key)) {
        entries.set(key, undefined);
      }
      return written(storage.delete(key));
    },
    deleteAll: () => {
      drop();
      // Nothing is stored from here on, so every key is known to be missing.
      loaded.add("");
      return written(storage.deleteAll());
    },
  };
}
