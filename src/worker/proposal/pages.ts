// The parts of a Proposal that one answer holds (Proposal R2.15): a page of its
// sections or of chosen rules, of search matches, of the version list or of the export,
// and the texts of a difference. Each page stays within a size budget, so an answer
// never grows with the Proposal, and a cursor names the version it was read from, so
// that the pages of one read agree while others edit. Nothing here reads storage.
import { WorkerError } from "../http.ts";
import {
  byteLength,
  type Difference,
  type Proposal,
  type RuleBlock,
  type Section,
} from "./model.ts";
import type { Version } from "./store.ts";

/** UTF-8 bytes of what one page holds. */
export const pageBytes = 48 * 1024;
export const matchesPerPage = 100;

const sizeOf = (value: unknown) => byteLength(JSON.stringify(value));

/** Where a page starts in the version it reads: an item, and a place within it. */
export interface Cursor {
  version: number;
  item: number;
  part: number;
}

const cursorText = ({ version, item, part }: Cursor) => `${version}.${item}.${part}`;

/**
 * A short mark of the sections or rule ids a read chose, which its cursors end with:
 * a cursor only counts places within that choice, so the next page must be asked with
 * the same one. It is the FNV-1a hash of the choice, and none for a read of all.
 */
export function selectionOf(sections: unknown, ids: unknown): string | undefined {
  if (sections === undefined && ids === undefined) {
    return undefined;
  }
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify({ sections, ids })) {
    hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

/** The page with the mark of its choice on the cursor of the next one. */
export function markedPage<T extends { next?: string }>(
  page: T,
  selection: string | undefined,
): T {
  return page.next === undefined || selection === undefined
    ? page
    : { ...page, next: `${page.next}.${selection}` };
}

function badCursor(): WorkerError {
  const message = "The cursor is not one of this read: send `next` as it came, " +
    "with the same `sections` or `ids` as the read that answered it";
  return new WorkerError(422, "CURSOR_INVALID", message);
}

/**
 * The place `cursor` names. It must be marked with the `selection` asked with it and,
 * with a `version`, be of that version.
 */
export function parseCursor(
  cursor: string,
  version?: number,
  selection?: string,
): Cursor {
  const form = /^(\d{1,10})\.(\d{1,10})\.(\d{1,10})(?:\.([0-9a-f]{1,8}))?$/;
  const match = form.exec(cursor);
  if (match === null || match[4] !== selection ||
    (version !== undefined && Number(match[1]) !== version)) {
    throw badCursor();
  }
  return { version: Number(match[1]), item: Number(match[2]), part: Number(match[3]) };
}

/** As many of `items` from `start` on as fit one page, and at least one. */
function slice<T>(items: readonly T[], start: number, most = Infinity): T[] {
  const taken: T[] = [];
  let used = 0;
  for (let i = start; i < items.length && taken.length < most; i += 1) {
    used += sizeOf(items[i]);
    if (taken.length > 0 && used > pageBytes) {
      break;
    }
    taken.push(items[i]);
  }
  return taken;
}

/** One page of `items`, and the cursor of the next one if there is more. */
export function itemPage<T>(
  items: readonly T[],
  version: number,
  start: number,
  most?: number,
): { items: T[]; next?: string } {
  const taken = slice(items, start, most);
  const end = start + taken.length;
  return end < items.length
    ? { items: taken, next: cursorText({ version, item: end, part: 0 }) }
    : { items: taken };
}

/** A rule and where it stands. */
export interface RulePlace {
  id: string;
  /** The number of its section. */
  section: number;
  text: string;
  deleted: boolean;
}

function allRules({ sections }: Proposal): RulePlace[] {
  return sections.flatMap(({ number, blocks }) => blocks
    .filter((block): block is RuleBlock => block.kind === "rule")
    // Only a numbered section holds rules.
    .map(({ id, text, deleted }) => ({ id, section: number!, text, deleted })));
}

/** The rules of `ids` in their order, and the ids the Proposal does not hold. */
export function rulesIn(proposal: Proposal, ids: readonly string[]) {
  const byId = new Map(allRules(proposal).map((rule) => [rule.id, rule]));
  const asked = [...new Set(ids)];
  return {
    rules: asked.flatMap((id) => byId.get(id) ?? []),
    missing: asked.filter((id) => !byId.has(id)),
  };
}

export function matchesOf(proposal: Proposal, query: string): RulePlace[] {
  const wanted = query.toLowerCase();
  return allRules(proposal).filter(({ text }) => text.toLowerCase().includes(wanted));
}

/** A section by its number, or by its position for one without a number. */
export type SectionChoice = number | { position: number };

/** A section, or a part of one too large for a page, with its place in the list. */
export type SectionPage = Section & { position: number; partial?: true };

/** The positions `choices` name, in order, and the choices that name none. */
function chosen({ sections }: Proposal, choices?: readonly SectionChoice[]) {
  if (choices === undefined) {
    return { positions: sections.map((_, position) => position), missing: [] };
  }
  const positions = new Set<number>();
  const missing = choices.filter((choice) => {
    const position = typeof choice === "number"
      ? sections.findIndex(({ number }) => number === choice)
      : choice.position;
    if (sections[position] === undefined) {
      return true;
    }
    positions.add(position);
    return false;
  });
  return { positions: [...positions].sort((a, b) => a - b), missing };
}

/**
 * One page of the chosen sections: whole sections while they fit, and a section that
 * is larger than a page split between its blocks and records.
 */
export function sectionPage(
  proposal: Proposal,
  version: number,
  choices: readonly SectionChoice[] | undefined,
  cursor: Cursor | undefined,
): { sections: SectionPage[]; missing: SectionChoice[]; next?: string } {
  const { positions, missing } = chosen(proposal, choices);
  const sections: SectionPage[] = [];
  let used = 0;
  let part = cursor?.part ?? 0;
  for (let item = cursor?.item ?? 0; item < positions.length; item += 1) {
    const position = positions[item];
    const section = proposal.sections[position];
    const next = (from: number) =>
      ({ sections, missing, next: cursorText({ version, item, part: from }) });
    const whole = { position, ...section };
    if (part === 0 && used + sizeOf(whole) <= pageBytes) {
      sections.push(whole);
      used += sizeOf(whole);
      continue;
    }
    if (sections.length > 0) {
      return next(0);
    }
    const { number, title, blocks, records } = section;
    const piece: SectionPage =
      { position, number, title, blocks: [], records: [], partial: true };
    used = sizeOf(piece);
    const all = [...blocks, ...records];
    let end = part;
    for (; end < all.length; end += 1) {
      used += sizeOf(all[end]);
      if (end > part && used > pageBytes) {
        break;
      }
    }
    piece.blocks = blocks.slice(part, end);
    piece.records =
      records.slice(Math.max(0, part - blocks.length), Math.max(0, end - blocks.length));
    sections.push(piece);
    if (end < all.length) {
      return next(end);
    }
    part = 0;
  }
  return { sections, missing };
}

/**
 * One slice of an export from `start` on. It ends at the end of a line, or inside a
 * line longer than a page between two characters, so that the slices joined are the
 * export.
 */
export function textPage(
  text: string,
  version: number,
  start: number,
): { markdown: string; next?: string } {
  let bytes = 0;
  let end = start;
  let line = start;
  while (end < text.length) {
    const point = text.codePointAt(end)!;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes > pageBytes) {
      break;
    }
    end += point > 0xffff ? 2 : 1;
    line = point === 10 ? end : line;
  }
  if (end >= text.length) {
    return { markdown: text.slice(start) };
  }
  const stop = line > start ? line : end;
  const next = cursorText({ version, item: stop, part: 0 });
  return { markdown: text.slice(start, stop), next };
}

/** The versions of a stored page that fit one answer. */
export function versionsWithin(page: { versions: Version[]; next?: number }) {
  const versions = slice(page.versions, 0);
  return versions.length < page.versions.length
    ? { versions, next: versions.at(-1)!.n + 1 }
    : page;
}

export interface DiffText {
  id: string;
  before?: string;
  after?: string;
}

/** The texts of the rules a difference lists, as far as one answer holds them. */
export function diffTexts(from: Proposal, to: Proposal, difference: Difference) {
  const textsOf = (proposal: Proposal) =>
    new Map(allRules(proposal).map(({ id, text }) => [id, text]));
  const before = textsOf(from);
  const after = textsOf(to);
  const { added, changed, deleted } = difference;
  const texts: DiffText[] = [];
  let used = 0;
  for (const id of [...added, ...changed, ...deleted]) {
    const found: DiffText = { id, before: before.get(id), after: after.get(id) };
    used += sizeOf(found);
    if (used > pageBytes) {
      return { texts, texts_complete: false };
    }
    texts.push(found);
  }
  return { texts, texts_complete: true };
}
