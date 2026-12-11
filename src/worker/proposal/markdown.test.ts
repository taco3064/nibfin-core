// The export format and the import that reads only it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { exportMarkdown, parseMarkdown } from "./markdown.ts";
import { checkStructure, type Proposal } from "./model.ts";

const proposal: Proposal = {
  sections: [
    {
      number: null,
      title: "About",
      blocks: [{ kind: "text", text: "Two lines\n- a plain bullet" }],
      records: [],
    },
    {
      number: 3,
      title: "Rules: 中文",
      blocks: [
        { kind: "rule", id: "R3.2", text: "Kept.", deleted: false },
        { kind: "rule", id: "R3.5", text: "(deleted) twice", deleted: true },
        { kind: "code", info: "md", text: "````\n## not a heading\n\n- R9.9 x" },
        { kind: "code", info: "", text: "" },
        { kind: "code", info: "", text: "\n" },
        { kind: "code", info: "", text: "a\n  \nb" },
        { kind: "rule", id: "R3.7", text: "Last.", deleted: false },
      ],
      records: [
        { kind: "text", text: "Why." },
        { kind: "code", info: "", text: "a ``` b" },
      ],
    },
    { number: 0, title: "Empty", blocks: [], records: [] },
  ],
};

const expected = `## About

Two lines
- a plain bullet

## 3. Rules: 中文

- R3.2 Kept.
- R3.5 (deleted) (deleted) twice

\`\`\`\`\`md
\`\`\`\`
## not a heading

- R9.9 x
\`\`\`\`\`

\`\`\`
\`\`\`

\`\`\`


\`\`\`

\`\`\`
a
  
b
\`\`\`

- R3.7 Last.

<details>
<summary>Records</summary>

Why.

\`\`\`\`
a \`\`\` b
\`\`\`\`

</details>

## 0. Empty
`;

describe("the markdown export", () => {
  it("writes the format and reads it back byte for byte", () => {
    assert.equal(exportMarkdown(proposal), expected);
    const read = parseMarkdown(expected);
    assert.deepEqual(read.errors, []);
    assert.deepEqual(read.proposal, proposal);
    assert.equal(exportMarkdown(read.proposal), expected);
    assert.deepEqual(checkStructure(read.proposal, read.lines), []);
  });

  it("reads back an empty Proposal", () => {
    const empty = exportMarkdown({ sections: [] });
    assert.equal(empty, "\n");
    assert.deepEqual(parseMarkdown(empty).errors, []);
  });

  const refused: Array<[string, string, RegExp]> = [
    ["an empty file", "", /line 1: the file must end with a newline/],
    ["no final newline", "## A", /line 1: the file must end with a newline/],
    ["a blank line at the end", "## A\n\n", /line 2: no blank line may end/],
    ["a carriage return", "## A\r\n", /line 1: a carriage return/],
    ["a blank line with spaces", "## A\n  \n\ntext\n", /line 2: a blank line must/],
    ["text before a heading", "text\n", /line 1: only a section heading may come first/],
    ["a leading blank line", "\n## A\n", /line 2: 0 blank line/],
    ["two blank lines", "## A\n\n\ntext\n", /line 4: 1 blank line.*not 2/],
    ["parted rules", "## 1. A\n\n- R1.1 a\n\n- R1.2 b\n", /line 5: 0 blank line/],
    ["a joined paragraph", "## A\ntext\n", /line 2: 1 blank line/],
    ["a rule without text", "## 1. A\n\n- R1.1\n", /line 3: a rule is/],
    ["a rule with a leading zero", "## 1. A\n\n- R01.1 a\n", /line 3: a rule is/],
    ["an open code block", "## A\n\n```\nx\n", /line 3: the code block is not closed/],
    ["a longer fence", "## A\n\n````\nx\n````\n", /line 3: the fence is one backtick/],
    ["an empty line as code", "## A\n\n```\n\n```\n", /line 3: an empty code block/],
    ["records before a section", "<details>\n", /line 1: the records come once/],
    ["records without summary", "## A\n\n<details>\n", /line 3: <summary>/],
    ["open records", "## A\n\n<details>\n<summary>Records</summary>\n\nx\n",
      /line 6: the records are not closed/],
    ["records open at a heading",
      "## A\n\n<details>\n<summary>Records</summary>\n\nx\n\n## B\n",
      /line 8: the records are not closed/],
    ["a rule in the records",
      "## 1. A\n\n<details>\n<summary>Records</summary>\n\n- R1.1 a\n\n</details>\n",
      /line 6: the records may not hold a rule/],
    ["empty records", "## A\n\n<details>\n<summary>Records</summary>\n\n</details>\n",
      /line 6: empty records/],
    ["a close without records", "## A\n\n</details>\n", /line 3: there are no records/],
    ["text after records",
      "## A\n\n<details>\n<summary>Records</summary>\n\nx\n\n</details>\n\ny\n",
      /line 10: only a section heading may follow/],
    ["a lone summary", "## A\n\n<summary>Records</summary>\n", /line 3: this line/],
  ];
  for (const [what, text, reason] of refused) {
    it(`refuses ${what}`, () => {
      assert.match(parseMarkdown(text).errors.join("\n"), reason);
    });
  }
});
