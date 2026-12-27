// The repositories a registration code can name (R5.99), and the rules of a station
// registered with such a code, called a limited station here: it serves those
// repositories and nothing else (R5.102). A named repository is held by GitHub's id, so
// that a rename or a reused name never changes which repository is meant.
//
// The build of the host and Core compiles this module, because the job queue's module
// imports it: it must import nothing that only runs in the Worker.

export interface NamedRepo {
  /** GitHub's id of the repository. */
  id: number;
  /** `owner/name` when the code was created. */
  repo: string;
}

/**
 * Whether the list of a limited station holds the repository `repo`, whose
 * registrations have the ids `ids`. When one of them has an id, the ids decide. When
 * none has one, for example because nobody has it registered any more, the name the
 * list stored decides.
 */
export function holdsRepo(
  list: readonly NamedRepo[],
  repo: string,
  ids: Iterable<number | undefined>,
): boolean {
  const known = new Set([...ids].filter((id) => id !== undefined));
  const name = repo.toLowerCase();
  return list.some((named) =>
    known.size > 0 ? known.has(named.id) : named.repo.toLowerCase() === name);
}

/**
 * Whether a limited station serves a repository, given the registration of that name by
 * the code's creator: it must exist, and its id must be in the list.
 */
export function servesRepo(
  list: readonly NamedRepo[],
  registration: { repoId?: number } | undefined,
): boolean {
  return list.some((named) => named.id === registration?.repoId);
}
