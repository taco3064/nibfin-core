// What a Proposal is and which writes keep it valid (Proposal R14.5, R14.7, R14.8):
// ordered sections of rules and id-less text, the checks of that structure, the ids a
// new version may hold, the edits of one batch and the difference of two versions.
// Nothing here reads storage or GitHub, and nothing judges what the text says.

/** A paragraph: no blank line, and no line the export format reads as structure. */
export interface TextBlock {
  kind: "text";
  text: string;
}

export interface CodeBlock {
  kind: "code";
  /** What follows the opening fence, usually the language. */
  info: string;
  text: string;
}

export interface RuleBlock {
  kind: "rule";
  /** `R<section>.<n>`; never reused or renumbered. */
  id: string;
  text: string;
  /** A deleted rule stays, marked. */
  deleted: boolean;
}

export type RecordBlock = TextBlock | CodeBlock;
export type Block = RuleBlock | RecordBlock;

export interface Section {
  /** Null for a section without a number, which cannot hold rules. */
  number: number | null;
  title: string;
  blocks: Block[];
  /** Shown folded after the body. */
  records: RecordBlock[];
}

export interface Proposal {
  sections: Section[];
}

/** The size limits; each refusal names the one it hit. The README lists them. */
export const limits = {
  /** UTF-8 bytes of the markdown export. */
  exportBytes: 1024 * 1024,
  sections: 100,
  rulesPerSection: 1000,
  /** UTF-8 bytes of one title, rule, paragraph or code block. */
  blockBytes: 16 * 1024,
  edits: 100,
  nameLength: 100,
  projects: 100,
  repos: 20,
  versionsPerPage: 100,
  /** UTF-8 bytes of one part of an import that is sent in parts. */
  partBytes: 32 * 1024,
  /** The most parts of one import. */
  parts: 64,
} as const;

/** The line of an imported file that a section or block starts on. */
export type Lines = ReadonlyMap<object, number>;

/** The largest section number and rule number. */
const maxNumber = 999_999_999;

const encoder = new TextEncoder();
export const byteLength = (text: string) => encoder.encode(text).length;

/** Whether the export format reads a line as something other than paragraph text. */
export const isStructure = (line: string) =>
  line.startsWith("## ") || line.startsWith("```") || /^- R\d+\.\d+(\s|$)/.test(line) ||
  ["<details>", "</details>", "<summary>Records</summary>"].includes(line);

export const isBlank = (line: string) => /^\s*$/.test(line);

/** The section and rule numbers of a well-formed id. */
export function ruleNumbers(id: string): { section: number; rule: number } | undefined {
  const match = /^R(0|[1-9]\d{0,8})\.([1-9]\d{0,8})$/.exec(id);
  return match === null
    ? undefined
    : { section: Number(match[1]), rule: Number(match[2]) };
}

// An edit is untyped input, so a refused batch may hold a block that is no object.
const rulesOf = (section: Section) =>
  section.blocks.filter((block): block is RuleBlock => block?.kind === "rule");

/**
 * The highest rule number a section holds, deleted rules included; 0 without any. Only
 * versions that passed the checks are asked, so every id is well formed.
 */
const highest = (section: Section) =>
  rulesOf(section).reduce((max, { id }) => Math.max(max, ruleNumbers(id)!.rule), 0);

const rulesById = ({ sections }: Proposal) =>
  new Map(sections.flatMap(rulesOf).map((rule) => [rule.id, rule]));

/** A reason about `item`, with the line it was imported from. */
const at = (lines: Lines | undefined, item: object, reason: string) => {
  const line = lines?.get(item);
  return line === undefined ? reason : `line ${line}: ${reason}`;
};

const oneLine = (text: string) => !/[\r\n]/.test(text) && !isBlank(text);

function sizeReasons(what: string, text: string): string[] {
  return byteLength(text) > limits.blockBytes
    ? [`${what} is larger than the ${limits.blockBytes} byte block limit`]
    : [];
}

const bodyKinds: ReadonlyArray<Block["kind"]> = ["rule", "text", "code"];
const recordKinds: ReadonlyArray<Block["kind"]> = ["text", "code"];

/** The string fields of each kind of block. */
const stringFields = {
  rule: ["id", "text"],
  text: ["text"],
  code: ["info", "text"],
} as const;

/**
 * Why `block` has not the shape of one of the `kinds` its list may hold. Edits come
 * from outside as JSON, so the declared types promise nothing about them.
 */
function shapeReasons(block: Block, kinds: typeof bodyKinds): string[] {
  const value = Object(block) as Record<string, unknown>;
  const kind = value.kind as Block["kind"];
  if (!kinds.includes(kind)) {
    return [`a block here is one of ${kinds.join(", ")}, not ${String(kind)}`];
  }
  const reasons = stringFields[kind]
    .filter((field) => typeof value[field] !== "string")
    .map((field) => `the ${field} of a ${kind} block must be a string`);
  if (kind === "rule" && typeof value.deleted !== "boolean") {
    reasons.push("the deleted mark of a rule block must be true or false");
  }
  return reasons;
}

/** What is wrong with a block of a section numbered `number`, if anything. */
function blockReasons(
  block: Block,
  number: number | null,
  kinds: typeof bodyKinds,
): string[] {
  const shape = shapeReasons(block, kinds);
  if (shape.length > 0) {
    return shape;
  }
  if (block.kind === "rule") {
    const { id, text, deleted } = block;
    const numbers = ruleNumbers(id);
    const reasons = sizeReasons(`rule ${id}`, text);
    if (numbers === undefined) {
      reasons.push(`rule id ${id} is not R<section>.<n>`);
    } else if (number === null) {
      reasons.push(`rule ${id} is in a section without a number`);
    } else if (numbers.section !== number) {
      reasons.push(`rule ${id} is in section ${number}`);
    }
    if (!oneLine(text)) {
      reasons.push(`rule ${id} must hold one line of text`);
    }
    if (!deleted && text.startsWith("(deleted)")) {
      reasons.push(`the text of rule ${id} may not start with (deleted)`);
    }
    // The mark of a Proposal written in Chinese; read as text, the rule would be live.
    if (!deleted && text.startsWith("（已刪除）")) {
      reasons.push(`the text of rule ${id} may not start with （已刪除）; ` +
        "a deleted rule is written `- R<s>.<n> (deleted) <text>`");
    }
    return reasons;
  }
  if (block.kind === "code") {
    const reasons = sizeReasons("a code block", block.info + block.text);
    if (/[\r\n`]/.test(block.info)) {
      reasons.push("the info of a code block is one line without a backtick");
    }
    if (block.text.includes("\r")) {
      reasons.push("a code block may not hold a carriage return");
    }
    return reasons;
  }
  const reasons = sizeReasons("a paragraph", block.text);
  const lines = block.text.split("\n");
  if (block.text.includes("\r") || lines.some(isBlank)) {
    reasons.push("a paragraph may hold no blank line and no carriage return");
  }
  const structure = lines.find(isStructure);
  if (structure !== undefined) {
    reasons.push(`a paragraph line would be read as structure: ${structure}`);
  }
  return reasons;
}

/** Everything wrong with the structure of `proposal`. */
export function checkStructure(proposal: Proposal, lines?: Lines): string[] {
  const reasons: string[] = [];
  const numbers = new Set<number>();
  const ids = new Set<string>();
  if (proposal.sections.length > limits.sections) {
    reasons.push(`more than the limit of ${limits.sections} sections`);
  }
  for (const section of proposal.sections) {
    const { number, title, blocks, records } = section;
    const fail = (item: object, found: string[]) =>
      reasons.push(...found.map((reason) => at(lines, item, reason)));
    if (number !== null) {
      if (!Number.isInteger(number) || number < 0 || number > maxNumber) {
        fail(section, [`${number} is not a section number`]);
      } else if (numbers.has(number)) {
        fail(section, [`section ${number} appears twice`]);
      }
      numbers.add(number);
    }
    if (typeof title !== "string" || !oneLine(title)) {
      fail(section, ["a section needs a title of one line"]);
    } else {
      fail(section, sizeReasons("a section title", title));
      if (number === null && /^\d+\. /.test(title)) {
        fail(section, [`a section without a number may not be titled ${title}`]);
      }
    }
    if (!Array.isArray(records)) {
      fail(section, ["the records of a section must be a list"]);
      continue;
    }
    if (rulesOf(section).length > limits.rulesPerSection) {
      const reason = `more than the limit of ${limits.rulesPerSection} rules per section`;
      fail(section, [reason]);
    }
    for (const block of blocks) {
      fail(block, blockReasons(block, number, bodyKinds));
      if (block?.kind === "rule") {
        if (ids.has(block.id)) {
          fail(block, [`rule ${block.id} appears twice`]);
        }
        ids.add(block.id);
      }
    }
    for (const block of records) {
      fail(block, blockReasons(block, number, recordKinds));
    }
  }
  return reasons;
}

/**
 * Why `next` may not follow `previous` (R14.7): every id ever issued stays, a deleted
 * rule stays deleted and a new id lies above every id its section holds, so none is
 * reused and no gap is filled. This is what lets the next id be read from the content.
 * Without a previous version only the structure counts.
 */
export function checkTransition(
  previous: Proposal | undefined,
  next: Proposal,
  lines?: Lines,
): string[] {
  if (previous === undefined) {
    return [];
  }
  const reasons: string[] = [];
  const now = rulesById(next);
  const before = rulesById(previous);
  const kept = new Map(next.sections.map((section) => [section.number, section]));
  const highestBefore = new Map<number, number>();
  for (const section of previous.sections) {
    if (section.number === null) {
      continue;
    }
    highestBefore.set(section.number, highest(section));
    if (rulesOf(section).length > 0 && !kept.has(section.number)) {
      reasons.push(
        `section ${section.number} holds rules and cannot be removed or renumbered`);
    }
  }
  for (const [id, rule] of before) {
    const found = now.get(id);
    if (found === undefined) {
      reasons.push(`rule ${id} may not be removed; mark it deleted`);
    } else if (rule.deleted && !found.deleted) {
      reasons.push(at(lines, found, `rule ${id} is deleted and cannot be restored`));
    }
  }
  for (const [id, rule] of now) {
    const numbers = ruleNumbers(id);
    if (!before.has(id) && numbers !== undefined &&
        numbers.rule <= (highestBefore.get(numbers.section) ?? 0)) {
      const reason = `rule ${id} is not above the section's highest number`;
      reasons.push(at(lines, rule, reason));
    }
  }
  return reasons;
}

/** A section without anything the format does not hold, in one order of fields. */
export function plainSection({ number, title, blocks, records }: Section): Section {
  const plain = <T extends Block>(block: T): T => {
    if (block.kind === "rule") {
      const { kind, id, text, deleted } = block;
      return { kind, id, text, deleted } as T;
    }
    if (block.kind === "code") {
      const { kind, info, text } = block;
      return { kind, info, text } as T;
    }
    return { kind: block.kind, text: block.text } as T;
  };
  return { number, title, blocks: blocks.map(plain), records: records.map(plain) };
}

/**
 * One change of a batch. `section` is a position in the list of sections, and `at` one
 * in the list it adds to, both as the earlier edits of the batch left them. The blocks
 * set on a section name each of its rules once, by id, where the rule is to stand.
 */
export type Edit =
  | { kind: "addSection"; number: number | null; title: string; at?: number }
  | {
    kind: "editSection";
    section: number;
    number?: number | null;
    title?: string;
    blocks?: Array<RecordBlock | { kind: "rule"; id: string }>;
    records?: RecordBlock[];
  }
  | { kind: "removeSection"; section: number }
  | { kind: "addRule"; section: number; text: string; at?: number }
  | { kind: "editRule"; id: string; text: string }
  | { kind: "deleteRule"; id: string }
  | { kind: "addRecord"; section: number; block: RecordBlock; at?: number };

type FieldType = "integer" | "string" | "number or null" | "list" | "object";

const hasType: Record<FieldType, (value: unknown) => boolean> = {
  integer: (value) => Number.isInteger(value),
  string: (value) => typeof value === "string",
  "number or null": (value) => value === null || Number.isInteger(value),
  list: (value) => Array.isArray(value),
  object: (value) => typeof value === "object" && value !== null,
};

/** The fields each kind of edit needs, and those it may leave out. */
const editFields: Record<Edit["kind"], {
  needs: Record<string, FieldType>;
  may?: Record<string, FieldType>;
}> = {
  addSection: {
    needs: { number: "number or null", title: "string" },
    may: { at: "integer" },
  },
  // `applyEdit` itself reports `blocks` that are no list.
  editSection: {
    needs: { section: "integer" },
    may: { number: "number or null", title: "string", records: "list" },
  },
  removeSection: { needs: { section: "integer" } },
  addRule: { needs: { section: "integer", text: "string" }, may: { at: "integer" } },
  editRule: { needs: { id: "string", text: "string" } },
  deleteRule: { needs: { id: "string" } },
  addRecord: { needs: { section: "integer", block: "object" }, may: { at: "integer" } },
};

/** Why `edit`, which comes from outside as JSON, is not one of the kinds of edit. */
export function editReasons(edit: unknown): string[] {
  const value = Object(edit) as Record<string, unknown>;
  const kind = value.kind as Edit["kind"];
  if (typeof kind !== "string" || !Object.hasOwn(editFields, kind)) {
    const kinds = Object.keys(editFields).join(", ");
    return [`an edit is one of ${kinds}, not ${String(kind)}`];
  }
  const { needs, may = {} } = editFields[kind];
  const present = Object.entries(may).filter(([name]) => value[name] !== undefined);
  return [...Object.entries(needs), ...present]
    .filter(([name, type]) => !hasType[type](value[name]))
    .map(([name, type]) => `the ${name} of ${kind} must be of type ${type}`);
}

const positionIn = (list: readonly unknown[], position: number) =>
  Number.isInteger(position) && position >= 0 && position <= list.length;

/** Applies one edit to `proposal` and answers why it could not, if it could not. */
function applyEdit(proposal: Proposal, edit: Edit): string | undefined {
  const { sections } = proposal;
  if (edit.kind === "addSection") {
    const { number, title, at: position = sections.length } = edit;
    if (!positionIn(sections, position)) {
      return `there is no position ${position} for a section`;
    }
    sections.splice(position, 0, { number, title, blocks: [], records: [] });
    return undefined;
  }
  if (edit.kind === "editRule" || edit.kind === "deleteRule") {
    const rule = rulesById(proposal).get(edit.id);
    if (rule === undefined) {
      return `there is no rule ${edit.id}`;
    }
    if (rule.deleted) {
      return `rule ${edit.id} is deleted`;
    }
    if (edit.kind === "editRule") {
      rule.text = edit.text;
    } else {
      rule.deleted = true;
    }
    return undefined;
  }
  const section = sections[edit.section];
  if (section === undefined) {
    return `there is no section at position ${edit.section}`;
  }
  if (edit.kind === "removeSection") {
    if (rulesOf(section).length > 0) {
      return `the section ${section.title} holds rules and cannot be removed`;
    }
    sections.splice(edit.section, 1);
    return undefined;
  }
  if (edit.kind === "addRecord") {
    const { block, at: position = section.records.length } = edit;
    if (!positionIn(section.records, position)) {
      return `there is no position ${position} for a record`;
    }
    section.records.splice(position, 0, block);
    return undefined;
  }
  if (edit.kind === "addRule") {
    const { text, at: position = section.blocks.length } = edit;
    if (section.number === null) {
      return `the section ${section.title} has no number, so it cannot hold rules`;
    }
    if (!positionIn(section.blocks, position)) {
      return `there is no position ${position} for a rule`;
    }
    const id = `R${section.number}.${highest(section) + 1}`;
    section.blocks.splice(position, 0, { kind: "rule", id, text, deleted: false });
    return undefined;
  }
  const rules = new Map(rulesOf(section).map((rule) => [rule.id, rule]));
  if (edit.blocks !== undefined) {
    if (!Array.isArray(edit.blocks)) {
      return `the blocks of ${section.title} must be a list`;
    }
    const blocks: Block[] = [];
    for (const block of edit.blocks) {
      if (block?.kind !== "rule") {
        blocks.push(block);
        continue;
      }
      const rule = rules.get(block.id);
      if (rule === undefined) {
        return `the section ${section.title} does not hold ${block.id} to place once`;
      }
      rules.delete(block.id);
      blocks.push(rule);
    }
    if (rules.size > 0) {
      return `the blocks of ${section.title} leave out ${[...rules.keys()].join(", ")}`;
    }
    section.blocks = blocks;
  }
  if (edit.number !== undefined) {
    section.number = edit.number;
  }
  section.title = edit.title ?? section.title;
  section.records = edit.records ?? section.records;
  return undefined;
}

/** A copy of `proposal` with the edits applied, and why any of them could not be. */
export function applyBatch(
  proposal: Proposal,
  edits: readonly Edit[],
): { next: Proposal; reasons: string[] } {
  const next = structuredClone(proposal);
  const reasons = edits.flatMap((edit, index) => {
    const malformed = editReasons(edit);
    if (malformed.length > 0) {
      return malformed.map((reason) => `edit ${index + 1}: ${reason}`);
    }
    return applyEdit(next, structuredClone(edit)) ?? [];
  });
  return { next, reasons };
}

export interface Difference {
  added: string[];
  changed: string[];
  deleted: string[];
  /** The numbers, or titles, of the sections whose content without ids differs. */
  sections: Array<number | string>;
}

/** The sections by what identifies them: the number, else the title and its turn. */
function keyed({ sections }: Proposal): Map<string, Section> {
  const turns = new Map<string, number>();
  return new Map(sections.map((section) => {
    if (section.number !== null) {
      return [`n${section.number}`, section];
    }
    const turn = turns.get(section.title) ?? 0;
    turns.set(section.title, turn + 1);
    return [`t${turn}:${section.title}`, section];
  }));
}

/** What differs from `from` to `to`. */
export function diffProposals(from: Proposal, to: Proposal): Difference {
  const before = rulesById(from);
  const after = rulesById(to);
  const added: string[] = [];
  const changed: string[] = [];
  const deleted = [...before.keys()].filter((id) => !after.has(id));
  for (const [id, rule] of after) {
    const old = before.get(id);
    if (old === undefined) {
      added.push(id);
    } else if (rule.deleted && !old.deleted) {
      deleted.push(id);
    } else if (rule.text !== old.text || rule.deleted !== old.deleted) {
      changed.push(id);
    }
  }
  // A rule of both versions counts by its place only; one of a single version not.
  const content = ({ title, blocks, records }: Section) => JSON.stringify([
    title,
    blocks.flatMap<RecordBlock | string>((block) => {
      if (block.kind !== "rule") {
        return [block];
      }
      return before.has(block.id) && after.has(block.id) ? [block.id] : [];
    }),
    records,
  ]);
  const old = keyed(from);
  const now = keyed(to);
  const sections = new Set<number | string>();
  const mark = (section: Section) => sections.add(section.number ?? section.title);
  for (const [key, section] of now) {
    const found = old.get(key);
    if (found === undefined || content(found) !== content(section)) {
      mark(section);
    }
  }
  for (const [key, section] of old) {
    if (!now.has(key)) {
      mark(section);
    }
  }
  const order = [...old.keys()].filter((key) => now.has(key));
  const moved = [...now.keys()].filter((key) => old.has(key));
  moved.forEach((key, index) => {
    if (order[index] !== key) {
      mark(now.get(key)!);
    }
  });
  return { added, changed, deleted, sections: [...sections] };
}
