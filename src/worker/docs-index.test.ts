// The pages, sections and matching of the docs site's text version. The fixture
// `testdata/docs/llms-full.txt` holds whole page blocks copied verbatim from the file
// published at https://taco3064.github.io/gh-nibfin/llms-full.txt on 2026-12-13 (the
// format of gh-nibfin commit e1404b4): Home, the CLI page, "Issues and labels",
// "Organization" and "Teams and hosting", the last two sharing the anchor `#hosting`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const { buildIndex, docsPage, hasPages, queryWords, searchDocs } =
  await import("./docs-index.ts");

const fixture = readFileSync(
  new URL("testdata/docs/llms-full.txt", import.meta.url), "utf8");
const site = "https://taco3064.github.io/gh-nibfin/";
const root = new URL(site);
const labels = `${site}how-it-works/issues-and-labels/`;

const block = (url: string, title: string, body: string) =>
  `<!-- page: ${url} -->\n# ${title}\n\n${body}\n`;
const search = (text: string, query: string) => searchDocs(buildIndex(text), query);
const urls = (text: string, query: string) => search(text, query).map((r) => r.url);
const headings = (text: string) =>
  buildIndex(text).sections.map(({ heading }) => heading);

describe("buildIndex", () => {
  const index = buildIndex(fixture);

  it("finds every page with its title, intro and anchored sections", () => {
    const intros = index.sections.filter(({ heading }) => heading === null);
    assert.deepEqual(intros.map(({ url }) => url), [
      site, `${site}cli/`, labels, `${site}organization/`,
      `${site}setup/teams-and-hosting/`,
    ]);
    assert.equal(intros[0].title, "Nibfin");
    const found = index.sections.map(({ url }) => url);
    assert.ok(found.includes(`${site}organization/#hosting`));
    assert.ok(found.includes(`${site}setup/teams-and-hosting/#hosting`));
  });

  it("reads no heading inside a code fence", () => {
    assert.match(fixture, /^## What to do$/m);
    assert.ok(!headings(fixture).includes("What to do"));
    const text = block("https://d.example/a/", "A", [
      "- ```md", "  ## In a list {#list}", "  ```",
      "> ~~~~", "> ## Quoted {#quoted}", "> ~~~", "> ```", "> ~~~~ js",
      "## Still fenced {#still}", "~~~~~", "## Out {#out}",
      "Text ``` in a line", "## Also out {#also}",
    ].join("\n"));
    assert.deepEqual(headings(text), [null, "Out", "Also out"]);
  });

  it("closes a fence left open at the end of its page", () => {
    const text = block("https://d.example/a/", "A", "```\n## Hidden {#hidden}") +
      block("https://d.example/b/", "B", "## Shown {#shown}\n```\n## No {#no}");
    assert.deepEqual(headings(text), [null, null, "Shown"]);
  });

  it("takes only a delimiter that starts and ends its own line", () => {
    assert.equal(hasPages("no pages"), false);
    assert.equal(hasPages("x <!-- page: https://d.example/ -->\n"), false);
    assert.equal(hasPages("<!-- page: https://d.example/\n"), false);
    const text = "## Before {#before}\nsee <!-- page: x -->\n" +
      "<!-- page: https://d.example/a/ -->\nbody without title";
    assert.deepEqual(buildIndex(text).sections.map(({ title, heading }) =>
      [title, heading]), [["", null]]);
  });
});

describe("queryWords", () => {
  it("splits at blanks and punctuation, keeping `-` and `_`", () => {
    assert.deepEqual(queryWords(" How do I `gh nibfin` --jobs, a_b?  GH "),
      ["how", "do", "gh", "nibfin", "--jobs", "a_b"]);
    assert.equal(queryWords("aa bb cc dd ee ff gg hh ii jj kk").length, 10);
    assert.deepEqual(queryWords("a . ?"), []);
  });
});

describe("searchDocs", () => {
  const two = block("https://d.example/a/", "Alpha",
    "## One {#one}\nstation station station.\n## Station {#two}\nnothing here");

  it("puts a heading match above body matches, ignoring case", () => {
    assert.deepEqual(urls(two, "STATION"),
      ["https://d.example/a/#two", "https://d.example/a/#one"]);
  });

  it("answers the title, heading, URL with anchor and excerpt", () => {
    const [first, second] = search(two, "station");
    assert.deepEqual(first, {
      title: "Alpha",
      heading: "Station",
      url: "https://d.example/a/#two",
      excerpt: "nothing here",
    });
    assert.equal(second.excerpt, "station station station.");
    const [intro] = search(block("https://d.example/b/", "Beta", "The intro."), "intro");
    assert.deepEqual(intro, {
      title: "Beta", heading: null, url: "https://d.example/b/", excerpt: "The intro.",
    });
  });

  it("cuts an excerpt around the first match without splitting a character", () => {
    const long = "😀".repeat(100);
    const text = block("https://d.example/a/", "A", `x${long}\n  needle  ${long}`);
    const [{ excerpt }] = search(text, "needle");
    assert.match(excerpt, /^…(?:😀)+ needle (?:😀)+…$/u);
    assert.ok(excerpt.length <= 244);
    assert.ok(excerpt.isWellFormed());
  });

  it("ends a cut excerpt before a whole character", () => {
    const [{ excerpt }] = search(
      block("https://d.example/a/", "Smile", "😀".repeat(200)), "smile");
    assert.ok(excerpt.isWellFormed());
    assert.equal(excerpt, `${"😀".repeat(119)}…`);
  });

  it("reads a last line with no line end", () => {
    const text = "<!-- page: https://d.example/a/ -->\n# A\n## Last {#last}";
    assert.deepEqual(headings(text), [null, "Last"]);
  });

  it("answers nothing for no match, and not for the delimiter line", () => {
    assert.deepEqual(search(two, "absent"), []);
    assert.deepEqual(search(two, "example"), []);
  });

  it("answers at most 8 sections, ties in document order", () => {
    const sections = Array.from({ length: 12 },
      (_, i) => `## S${i} {#s${i}}\nsame`).join("\n");
    assert.deepEqual(urls(block("https://d.example/a/", "A", sections), "same"),
      Array.from({ length: 8 }, (_, i) => `https://d.example/a/#s${i}`));
  });

  it("counts 10 hits a section and follows a word through 2,000", () => {
    const text = block("https://d.example/a/", "A", [
      `## Many {#many}\n${"word ".repeat(30)}`,
      `## Two {#both}\n${"word ".repeat(10)}other`,
    ].join("\n"));
    assert.deepEqual(urls(text, "word other"),
      ["https://d.example/a/#both", "https://d.example/a/#many"]);
    const late = block("https://d.example/a/", "A",
      `## Early {#early}\n${"word ".repeat(2000)}\n## Late {#late}\nword`);
    assert.deepEqual(urls(late, "word"), ["https://d.example/a/#early"]);
  });

  it("keeps positions when a letter grows in lowercase", () => {
    const text = block("https://d.example/a/", "A", `${"İ".repeat(300)} needle`);
    assert.match(search(text, "needle")[0].excerpt, /needle$/);
  });

  it("finds sections of the real file", () => {
    const [first] = searchDocs(buildIndex(fixture), "consent before work starts");
    assert.equal(first.url, `${labels}#consent-before-work-starts`);
  });
});

describe("docsPage", () => {
  const page = (path: string) => docsPage(fixture, root, path);

  it("finds a page by URL, site path or relative path", () => {
    const found = page(labels);
    assert.equal(found?.url, labels);
    assert.ok(found.content.startsWith(`<!-- page: ${labels} -->\n# `));
    assert.ok(fixture.includes(found.content));
    assert.ok(!found.content.includes("page: ", 20));
    for (const path of [
      `${labels}#labels-and-states`,
      "how-it-works/issues-and-labels",
      "/gh-nibfin/how-it-works/issues-and-labels/?x=1",
      "/how-it-works/issues-and-labels/",
    ]) {
      assert.deepEqual(page(path), found, path);
    }
    assert.equal(page("/")?.url, site);
    assert.equal(page("organization")?.title, "Organizations");
    assert.equal(page("setup/teams-and-hosting/")?.url,
      `${site}setup/teams-and-hosting/`);
  });

  it("answers nothing for an unknown page or a bad path", () => {
    for (const path of ["nothing/", "http://[", "https://other.example/cli/"]) {
      assert.equal(page(path), undefined, path);
    }
  });

  it("skips a delimiter that is not a line of its own", () => {
    const url = "https://d.example/a/";
    const text = `x <!-- page: ${url} -->\n<!-- page: ${url} --> y\n` +
      `<!-- page: ${url} -->`;
    assert.deepEqual(docsPage(text, new URL("https://d.example/"), "a"),
      { url, title: "", content: `<!-- page: ${url} -->` });
  });
});
