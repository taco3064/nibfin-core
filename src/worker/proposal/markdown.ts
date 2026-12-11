// The markdown form of a Proposal, which is its export and the only form an import
// accepts (Proposal R14.9, R14.12). The README gives the format under "Proposal export
// format"; exporting what an import read gives the same bytes again.
import {
  type Block,
  isBlank,
  isStructure,
  type Lines,
  type Proposal,
  type RecordBlock,
  ruleNumbers,
  type Section,
} from "./model.ts";

/** A backtick fence longer than any run of backticks inside the block. */
function fenceFor(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

function renderBlock(block: Block): string {
  if (block.kind === "rule") {
    return `- ${block.id} ${block.deleted ? "(deleted) " : ""}${block.text}`;
  }
  if (block.kind === "code") {
    const fence = fenceFor(block.text);
    const body = block.text === "" ? "" : `${block.text}\n`;
    return `${fence}${block.info}\n${body}${fence}`;
  }
  return block.text;
}

function renderSection({ number, title, blocks, records }: Section): string {
  let text = number === null ? `## ${title}` : `## ${number}. ${title}`;
  blocks.forEach((block, index) => {
    const joined = block.kind === "rule" && blocks[index - 1]?.kind === "rule";
    text += (joined ? "\n" : "\n\n") + renderBlock(block);
  });
  if (records.length > 0) {
    const body = records.map(renderBlock).join("\n\n");
    text += `\n\n<details>\n<summary>Records</summary>\n\n${body}\n\n</details>`;
  }
  return text;
}

export function exportMarkdown({ sections }: Proposal): string {
  return `${sections.map(renderSection).join("\n\n")}\n`;
}

/**
 * What a markdown file holds, with the line each section and block starts on and every
 * place where it leaves the format. A file with such an error is to be refused whole.
 */
export function parseMarkdown(
  text: string,
): { proposal: Proposal; lines: Lines; errors: string[] } {
  const sections: Section[] = [];
  const lines = new Map<object, number>();
  const errors: string[] = [];
  const rows = text.split("\n");
  const fail = (index: number, reason: string) =>
    errors.push(`line ${index + 1}: ${reason}`);
  if (text.endsWith("\n")) {
    rows.pop();
  } else {
    fail(rows.length - 1, "the file must end with a newline");
  }
  rows.forEach((row, index) => {
    if (row.includes("\r")) {
      fail(index, "a carriage return is not allowed");
    }
  });

  /** Where the next line is read: the body, the records or past the records. */
  let place: "body" | "records" | "closed" = "body";
  let previous: "start" | "rule" | "other" = "start";
  let blanks = 0;
  /** Reports blank lines other than the `wanted` ones before the line at `index`. */
  const spaced = (index: number, wanted: number) => {
    if (blanks !== wanted) {
      fail(index, `${wanted} blank line(s) must come before this line, not ${blanks}`);
    }
    blanks = 0;
  };
  /** Adds a block that starts at `index` to the section being read. */
  const add = (index: number, block: Block) => {
    const section = sections.at(-1);
    if (section === undefined) {
      fail(index, "only a section heading may come first");
    } else if (place === "closed") {
      fail(index, "only a section heading may follow the records");
    } else if (place === "body") {
      section.blocks.push(block);
    } else if (block.kind === "rule") {
      fail(index, "the records may not hold a rule; a record line may not start " +
        "with `- R<n>.<n> `, so reword it");
    } else {
      section.records.push(block);
    }
    lines.set(block, index + 1);
  };
  const endRecords = (index: number) => {
    if (place === "records") {
      fail(index, "the records are not closed with </details>; add it after them");
    }
  };

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (isBlank(row)) {
      // Lines inside a code block are read with it, so they may hold spaces.
      if (row !== "" && !row.includes("\r")) {
        fail(index, "a blank line must be empty");
      }
      blanks += 1;
      continue;
    }
    const first = previous === "start";
    const rule = /^- (R\d+\.\d+)(?:\s|$)/.exec(row);
    spaced(index, first || (rule !== null && previous === "rule") ? 0 : 1);
    previous = rule === null ? "other" : "rule";
    if (row.startsWith("## ")) {
      endRecords(index);
      place = "body";
      const numbered = /^## (0|[1-9]\d{0,8})\. (.*)$/s.exec(row);
      const section: Section = {
        number: numbered === null ? null : Number(numbered[1]),
        title: numbered === null ? row.slice(3) : numbered[2],
        blocks: [],
        records: [],
      };
      sections.push(section);
      lines.set(section, index + 1);
    } else if (rule !== null) {
      const id = rule[1];
      let rest = row.slice(id.length + 3);
      const deleted = rest.startsWith("(deleted) ");
      rest = deleted ? rest.slice("(deleted) ".length) : rest;
      if (ruleNumbers(id) === undefined || row[id.length + 2] !== " ") {
        fail(index, "a rule is `- R<section>.<n> <text>`");
      } else {
        add(index, { kind: "rule", id, text: rest, deleted });
      }
    } else if (row.startsWith("```")) {
      const [, fence, info] = /^(`+)(.*)$/s.exec(row)!;
      let end = index + 1;
      while (end < rows.length && rows[end] !== fence) {
        end += 1;
      }
      const body = rows.slice(index + 1, end);
      const code: RecordBlock = { kind: "code", info, text: body.join("\n") };
      if (end === rows.length) {
        fail(index, "the code block is not closed");
      } else if (body.length === 1 && body[0] === "") {
        fail(index, "an empty code block has no line between its fences");
      } else if (fence !== fenceFor(code.text)) {
        fail(index, "the fence is one backtick longer than the longest run inside, " +
          `and at least three; use ${fenceFor(code.text).length} backticks`);
      }
      add(index, code);
      index = end;
    } else if (row === "<details>") {
      if (place !== "body" || sections.length === 0) {
        fail(index, "the records come once, at the end of a section");
      }
      place = "records";
      if (rows[index + 1] === "<summary>Records</summary>") {
        index += 1;
      } else {
        fail(index, "<summary>Records</summary> must follow <details>; " +
          "add it as the next line");
      }
    } else if (row === "</details>") {
      if (place !== "records") {
        fail(index, "there are no records to close");
      } else if (sections.at(-1)?.records.length === 0) {
        fail(index, "empty records are left out");
      }
      place = "closed";
    } else if (isStructure(row)) {
      fail(index, "this line belongs to the records' opening");
    } else {
      let end = index + 1;
      while (end < rows.length && !isBlank(rows[end]) && !isStructure(rows[end])) {
        end += 1;
      }
      add(index, { kind: "text", text: rows.slice(index, end).join("\n") });
      index = end - 1;
    }
  }
  endRecords(rows.length - 1);
  if (blanks > 0 && !(sections.length === 0 && rows.length === 1)) {
    fail(rows.length - 1, "no blank line may end the file");
  }
  return { proposal: { sections }, lines, errors };
}
