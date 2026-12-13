// Finds pages and sections in the plain-text version of the public docs site,
// `llms-full.txt`, as gh-nibfin writes it (Proposal R9.77): each page starts with a
// `<!-- page: URL -->` line followed by its `# title`, and each section heading ends in
// ` {#anchor}`. Matching is plain text, with no model or vector index (R1.16). The Worker
// has about 10 ms of CPU a request, so this scans with native string searches and runs a
// regex only on the few lines such a search points at, never on every line.

const delimiter = "<!-- page: ";
const delimiterEnd = " -->";
const maxWords = 10;
/** A word found this often carries little signal, so scanning for it stops here. */
const maxWordHits = 2000;
/** The most one word adds to a section's score from the hits in its text. */
const maxSectionHits = 10;
/** What a word in a page title or a section heading adds to the score. */
const headingWeight = 5;
export const maxResults = 8;
const excerptLength = 240;
/** How much of an excerpt comes before the first matched word. */
const excerptLead = 80;

interface Delimiter {
  /** Where the delimiter line starts. */
  start: number;
  url: string;
  /** Where the line after it starts. */
  body: number;
}

interface Page {
  url: string;
  title: string;
  start: number;
  body: number;
  end: number;
}

interface Section {
  url: string;
  title: string;
  heading: string | null;
  /** The title and heading in lowercase, whose words weigh more. */
  headingText: string;
  /** Where its own line starts, or for a page intro the line after the delimiter. */
  start: number;
  /** Where the text under its heading starts, which an excerpt is cut from. */
  body: number;
  end: number;
}

export interface DocsIndex {
  text: string;
  /** `text` in lowercase, position for position. */
  lower: string;
  sections: Section[];
}

export interface DocsResult {
  title: string;
  heading: string | null;
  url: string;
  excerpt: string;
}

export interface DocsPage {
  url: string;
  title: string;
  content: string;
}

const lineStartOf = (text: string, at: number) =>
  at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;

function lineEndOf(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
}

/** The first page delimiter line at or after `from`. */
function nextDelimiter(text: string, from: number): Delimiter | undefined {
  for (let at = text.indexOf(delimiter, from); at >= 0;
    at = text.indexOf(delimiter, at + 1)) {
    if (at !== lineStartOf(text, at)) {
      continue;
    }
    const end = lineEndOf(text, at);
    const line = text.slice(at, end);
    if (line.endsWith(delimiterEnd)) {
      const url = line.slice(delimiter.length, -delimiterEnd.length);
      return { start: at, url, body: Math.min(end + 1, text.length) };
    }
  }
  return undefined;
}

/** Whether `text` holds a page, without which it is not the docs file. */
export const hasPages = (text: string) => nextDelimiter(text, 0) !== undefined;

/** The page title on the line at `at`, which follows the delimiter. */
function titleAt(text: string, at: number): string {
  return text.startsWith("# ", at) ? text.slice(at + 2, lineEndOf(text, at)) : "";
}

function pagesOf(text: string): Page[] {
  const pages: Page[] = [];
  for (let found = nextDelimiter(text, 0); found !== undefined;
    found = nextDelimiter(text, found.body)) {
    const previous = pages.at(-1);
    if (previous !== undefined) {
      previous.end = found.start;
    }
    pages.push({ ...found, title: titleAt(text, found.body), end: text.length });
  }
  return pages;
}

interface Fence {
  at: number;
  mark: string;
  length: number;
  /** Whether nothing follows on its line, as a closing fence needs. */
  bare: boolean;
}

/**
 * The runs of three or more backticks or tildes that open a line, after blanks, quote
 * marks or list markers only: the rule gh-nibfin's own check of the file uses.
 */
function fencesOf(text: string): Fence[] {
  const fences: Fence[] = [];
  for (const mark of ["`", "~"]) {
    const run = mark.repeat(3);
    let at = text.indexOf(run);
    while (at >= 0) {
      let after = at + run.length;
      while (text[after] === mark) {
        after += 1;
      }
      const before = text.slice(lineStartOf(text, at), at);
      if (/^[\s>]*(?:(?:[-*+]|\d+\.)\s+)*$/.test(before)) {
        const rest = text.slice(after, lineEndOf(text, after));
        fences.push({ at, mark, length: after - at, bare: rest.trim() === "" });
      }
      at = text.indexOf(run, after);
    }
  }
  return fences.sort((a, b) => a.at - b.at);
}

/**
 * The stretches inside code fences, in order. A fence still open where its page ends is
 * closed there, so that it cannot hide the headings of later pages.
 */
function fencedSpans(text: string, pages: readonly Page[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let open: (Fence & { limit: number }) | undefined;
  let next = 0;
  for (const fence of fencesOf(text)) {
    if (open !== undefined && fence.at >= open.limit) {
      spans.push([open.at, open.limit]);
      open = undefined;
    }
    if (open === undefined) {
      while (next < pages.length && pages[next].start <= fence.at) {
        next += 1;
      }
      open = { ...fence, limit: pages[next]?.start ?? text.length };
    } else if (fence.mark === open.mark && fence.length >= open.length && fence.bare) {
      spans.push([open.at, fence.at]);
      open = undefined;
    }
  }
  if (open !== undefined) {
    spans.push([open.at, open.limit]);
  }
  return spans;
}

interface Heading {
  start: number;
  body: number;
  heading: string;
  anchor: string;
}

/** The lines of 2 to 6 `#` that end in an anchor and lie outside every code fence. */
function headingsOf(text: string, spans: ReadonlyArray<[number, number]>): Heading[] {
  const headings: Heading[] = [];
  let span = 0;
  let at = text.indexOf(" {#");
  while (at >= 0) {
    const start = lineStartOf(text, at);
    const end = lineEndOf(text, at);
    const found = /^#{2,6} (.*) \{#([^{}\s]+)\}$/.exec(text.slice(start, end));
    if (found !== null) {
      while (span < spans.length && spans[span][1] <= start) {
        span += 1;
      }
      if (span === spans.length || start < spans[span][0]) {
        const body = Math.min(end + 1, text.length);
        headings.push({ start, body, heading: found[1], anchor: found[2] });
      }
    }
    at = text.indexOf(" {#", end);
  }
  return headings;
}

/** The pages and sections of `text`, ready to be searched. */
export function buildIndex(text: string): DocsIndex {
  const pages = pagesOf(text);
  const headings = headingsOf(text, fencedSpans(text, pages));
  const sections: Section[] = [];
  let next = 0;
  for (const page of pages) {
    const add = (
      url: string,
      heading: string | null,
      start: number,
      body: number,
    ) => sections.push({
      url,
      title: page.title,
      heading,
      headingText: `${page.title}\n${heading ?? ""}`.toLowerCase(),
      start,
      body,
      end: page.end,
    });
    const titled = text.startsWith("# ", page.body);
    add(page.url, null, page.body,
      titled ? Math.min(lineEndOf(text, page.body) + 1, page.end) : page.body);
    // A heading before the first page belongs to none.
    while (next < headings.length && headings[next].start < page.body) {
      next += 1;
    }
    for (; next < headings.length && headings[next].start < page.end; next += 1) {
      const { start, body, heading, anchor } = headings[next];
      sections[sections.length - 1].end = start;
      add(`${page.url}#${anchor}`, heading, start, body);
    }
  }
  // `İ` alone grows in lowercase, which would shift every later position.
  const lower = text.replaceAll("İ", "I").toLowerCase();
  return { text, lower, sections };
}

/**
 * The words a query is matched by: split at blanks and ASCII punctuation other than `-`
 * and `_`, lowercased, without repeats or single characters, and the first 10 only.
 */
export function queryWords(query: string): string[] {
  const words = query.toLowerCase().split(/[\s!-,./:-@[-^`{-~]+/)
    .filter((word) => word.length >= 2);
  return [...new Set(words)].slice(0, maxWords);
}

const splitsPair = (text: string, at: number) =>
  /^[\uDC00-\uDFFF]/.test(text.charAt(at));

/** About 240 characters of a section's text around `match`, on one line. */
function excerptOf(text: string, { body, end }: Section, match: number | undefined) {
  let from = match === undefined ? body : Math.max(body, match - excerptLead);
  let to = Math.min(end, from + excerptLength);
  // Neither cut may split a character of two code units.
  from -= splitsPair(text, from) ? 1 : 0;
  to -= splitsPair(text, to) ? 1 : 0;
  const shown = text.slice(from, to).replace(/\s+/g, " ").trim();
  const before = text.slice(body, from).trim() === "" ? "" : "…";
  const after = text.slice(to, end).trim() === "" ? "" : "…";
  return `${before}${shown}${after}`;
}

/** The sections that match the words of `query`, best first, ties in document order. */
export function searchDocs(
  { text, lower, sections }: DocsIndex,
  query: string,
): DocsResult[] {
  const scores = sections.map(() => 0);
  /** Where each section's first matched word is in the text under its heading. */
  const matches: Array<number | undefined> = sections.map(() => undefined);
  for (const word of queryWords(query)) {
    let section = 0;
    let counted = -1;
    let inSection = 0;
    let at = lower.indexOf(word);
    for (let hits = 0; at >= 0 && hits < maxWordHits; hits += 1) {
      while (section + 1 < sections.length && sections[section + 1].start <= at) {
        section += 1;
      }
      const { start, body, end } = sections[section];
      if (at >= start && at < end) {
        inSection = counted === section ? inSection + 1 : 1;
        counted = section;
        scores[section] += inSection <= maxSectionHits ? 1 : 0;
        if (at >= body && !(matches[section]! <= at)) {
          matches[section] = at;
        }
      }
      at = lower.indexOf(word, at + word.length);
    }
    sections.forEach(({ headingText }, i) => {
      scores[i] += headingText.includes(word) ? headingWeight : 0;
    });
  }
  return sections
    .map((section, i) => ({ section, score: scores[i], match: matches[i] }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults)
    .map(({ section, match }) => ({
      title: section.title,
      heading: section.heading,
      url: section.url,
      excerpt: excerptOf(text, section, match),
    }));
}

/** `path` as an absolute page URL, without query or fragment and ending in `/`. */
function pageUrl(path: string, base: URL): string | undefined {
  let url: URL;
  try {
    url = new URL(path, base);
  } catch {
    return undefined;
  }
  url.search = "";
  url.hash = "";
  if (!url.pathname.endsWith("/")) {
    url.pathname += "/";
  }
  return url.href;
}

/**
 * The page `path` names: its full URL, or its path on the site at `siteRoot`, with or
 * without the site's own leading path. It needs no index, only the page's own lines.
 */
export function docsPage(
  text: string,
  siteRoot: URL,
  path: string,
): DocsPage | undefined {
  // A root path that leaves out the site's folder is tried again below the site root.
  const asked = path.startsWith("/") ? [path, `.${path}`] : [path];
  for (const candidate of asked) {
    const url = pageUrl(candidate, siteRoot);
    if (url === undefined) {
      continue;
    }
    const line = `${delimiter}${url}${delimiterEnd}`;
    for (let at = text.indexOf(line); at >= 0; at = text.indexOf(line, at + 1)) {
      const after = at + line.length;
      if (at !== lineStartOf(text, at) || (after < text.length && text[after] !== "\n")) {
        continue;
      }
      const next = text.indexOf(`\n${delimiter}`, after);
      return {
        url,
        title: titleAt(text, after + 1),
        content: text.slice(at, next < 0 ? text.length : next).trimEnd(),
      };
    }
  }
  return undefined;
}
