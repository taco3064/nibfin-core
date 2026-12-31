// What a station says of itself as a whole, over every App installation it serves: its
// job limit and whether its places are shared (Proposal R5.43). Each installation is
// told only the places its own jobs use or could take, so a reader that adds up
// accounts needs both to count a shared station once. Only the station knows them: the
// Worker keeps installations apart. Nothing here says which account shares, how many do
// or what their jobs are, and nothing that starts a job reads any of it.

const maxSlots = 64;

/** The `whole` of a `hello`. */
export interface Whole {
  /** The station's whole job limit, 0 without a provider. */
  jobs: number;
  /** Whether the station serves more than one App installation. */
  shared: boolean;
}

/**
 * The `whole` a `hello` declares, or undefined when it says nothing valid. It comes from
 * the station and only changes what is shown, so a bad value never makes the `hello`
 * invalid.
 */
export function wholeOf(value: unknown): Whole | undefined {
  const { jobs, shared } = (value ?? {}) as { jobs?: unknown; shared?: unknown };
  return Number.isInteger(jobs) && (jobs as number) >= 0 &&
    (jobs as number) <= maxSlots && typeof shared === "boolean"
    ? { jobs: jobs as number, shared }
    : undefined;
}

/** What a host entry of `/status` shows of `whole`; no field when it is not known. */
export function wholeFields(whole: Whole | undefined) {
  return whole === undefined
    ? {}
    : { jobLimit: whole.jobs, sharesPlaces: whole.shared };
}

/**
 * Whether the online stations of `hosts` share places: `true` when one says so, `false`
 * when there are some and all say that they do not, else no field.
 */
export function sharesPlacesOf(
  hosts: ReadonlyArray<{ online: boolean; sharesPlaces?: boolean }>,
): { sharesPlaces?: boolean } {
  const said = hosts.filter((host) => host.online).map((host) => host.sharesPlaces);
  if (said.includes(true)) {
    return { sharesPlaces: true };
  }
  return said.length > 0 && said.every((one) => one === false)
    ? { sharesPlaces: false }
    : {};
}
