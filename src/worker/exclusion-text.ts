// The visible part of a repair record (Proposal R4.49, R9.53) as Core writes it
// (`repair-agent.ts`), for the Worker's callers to show. Core never reads these lines
// back, so they are parsed only here; what does not parse is left out. The results are
// the same as gh-nibfin's reader gives for the same record.

/** One numbered option of a record that waits for a choice. */
export interface Option {
  number: number;
  title: string;
  consequence: string;
  issue_change: string;
  recommended: boolean;
}

/** One numbered follow-up step: a link or a command, or neither. */
export interface Step {
  text: string;
  link?: string;
  command?: string;
}

/** What to file at Nibfin for an error of Nibfin's own process. */
export interface BugReport {
  url: string;
  title: string;
  body: string;
}

export interface RecordText {
  category: string;
  reason: string;
  evidence: string;
  done: string;
  advice: string;
  options: Option[];
  steps: Step[];
  bug_report: BugReport | null;
}

/** The indentation of an item's lines (Core's `indent`). */
const indent = "   ";

const optionItem = /^([1-9][0-9]*)\. \*\*(.*)\*\*( \(recommended\))?$/;
const stepItem = /^([1-9][0-9]*)\. (.*)$/;
const fenceOpen = /^(`{3,})[^`]*$/;

/**
 * The lines before the first `### ` section and the lines of each section. A fence at
 * the start of a line is one block, so a heading inside it is text.
 */
function split(lines: readonly string[]) {
  const head: string[] = [];
  const sections = new Map<string, string[]>();
  let current = head;
  for (let i = 0; i < lines.length; i += 1) {
    const fence = fenceOpen.exec(lines[i]);
    if (fence !== null) {
      const close = lines.indexOf(fence[1], i + 1);
      const end = close === -1 ? lines.length - 1 : close;
      current.push(...lines.slice(i, end + 1));
      i = end;
    } else if (lines[i].startsWith("### ")) {
      const name = lines[i].slice(4).trim();
      current = sections.get(name) ?? [];
      sections.set(name, current);
    } else {
      current.push(lines[i]);
    }
  }
  return { head, sections };
}

/**
 * The value of the first top-level `- <name>: ` item with the lines that continue it:
 * up to a blank line or another item. With `nested`, indented items belong to it and
 * keep their lines.
 */
function field(lines: readonly string[], name: string, nested = false): string {
  const prefix = `- ${name}: `;
  const at = lines.findIndex((line) => line.startsWith(prefix));
  if (at === -1) {
    return "";
  }
  const ends = nested ? /^- / : /^ *- /;
  const found = [lines[at].slice(prefix.length)];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === "" || ends.test(line)) {
      break;
    }
    found.push(nested ? line.trimEnd() : line.trim());
  }
  return found.join(nested ? "\n" : " ").trim();
}

/** A section's numbered items: each line `item` matches starts one. */
function items(lines: readonly string[], item: RegExp): string[][] {
  const found: string[][] = [];
  for (const line of lines) {
    if (item.test(line)) {
      found.push([line]);
    } else {
      found.at(-1)?.push(line);
    }
  }
  return found;
}

function trimBlank(lines: readonly string[]): string[] {
  const filled = (line: string) => line.trim() !== "";
  const first = lines.findIndex(filled);
  return first === -1 ? [] : lines.slice(first, lines.findLastIndex(filled) + 1);
}

/** An item's body without its indentation; a line without it ends the body. */
function dedent(lines: readonly string[]): string[] {
  const end = lines.findIndex((line) => line !== "" && !line.startsWith(indent));
  const body = end === -1 ? lines : lines.slice(0, end);
  return trimBlank(body.map((line) => line.slice(indent.length)));
}

function parseOptionItem([first, ...rest]: string[]): Option {
  const [, number, title, recommended] = optionItem.exec(first)!;
  const body = dedent(rest);
  const marker = "Issue change: ";
  const at = body.findIndex((line) => line.startsWith(marker));
  const change = at === -1 ? [] : [body[at].slice(marker.length), ...body.slice(at + 1)];
  return {
    number: Number(number),
    title,
    consequence: trimBlank(at === -1 ? body : body.slice(0, at)).join("\n"),
    issue_change: trimBlank(change).join("\n"),
    recommended: recommended !== undefined,
  };
}

function parseStepItem([first, ...rest]: string[]): Step {
  const step: Step = { text: stepItem.exec(first)![2] };
  const body = dedent(rest);
  for (let i = 0; i < body.length; i += 1) {
    if (body[i].startsWith("Link: ") && step.link === undefined) {
      step.link = body[i].slice("Link: ".length).trim();
      continue;
    }
    const fence = fenceOpen.exec(body[i]);
    if (fence !== null && step.command === undefined) {
      const end = body.indexOf(fence[1], i + 1);
      if (end === -1) {
        break;
      }
      step.command = body.slice(i + 1, end).join("\n");
      i = end;
    }
  }
  return step;
}

function parseBugReport(lines: readonly string[]): BugReport | null {
  const report = { url: "", title: "", body: "" };
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith("File it at ") && report.url === "") {
      report.url = lines[i].slice("File it at ".length).split(" ")[0];
      continue;
    }
    if (lines[i].startsWith("Title: ") && report.title === "") {
      report.title = lines[i].slice("Title: ".length).trim();
      continue;
    }
    const fence = fenceOpen.exec(lines[i]);
    if (fence !== null && report.body === "") {
      const end = lines.indexOf(fence[1], i + 1);
      if (end === -1) {
        break;
      }
      report.body = lines.slice(i + 1, end).join("\n");
      i = end;
    }
  }
  return report.url === "" && report.title === "" && report.body === "" ? null : report;
}

export function parseRecordText(body: string): RecordText {
  const { head, sections } = split(body.replaceAll("\r\n", "\n").split("\n"));
  return {
    category: field(head, "Category"),
    reason: field(head, "Reason"),
    evidence: field(head, "Evidence", true),
    done: field(head, "Done"),
    advice: field(head, "Advice"),
    options: items(sections.get("Options") ?? [], optionItem).map(parseOptionItem),
    steps: items(sections.get("Steps") ?? [], stepItem).map(parseStepItem),
    bug_report: parseBugReport(sections.get("Bug report for Nibfin") ?? []),
  };
}

/**
 * Whether the options are what a record that waits for a choice carries: 2–4 options
 * numbered 1..n, each with a title, exactly one recommended.
 */
export function validOptions(options: readonly Option[]): boolean {
  return (
    options.length >= 2 &&
    options.length <= 4 &&
    options.every((option, i) => option.number === i + 1 && option.title.trim() !== "") &&
    options.filter((option) => option.recommended).length === 1
  );
}
