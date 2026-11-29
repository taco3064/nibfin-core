import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StageError } from "./errors.ts";
import { fencedBlocks, parseAgentResult, resultFormat, textField } from "./result.ts";

const outcomes = ["done", "blocked"] as const;
const block = (json: string, open = "```nibfin-result", close = "```") =>
  `${open}\n${json}\n${close}`;

/** The reason for a block that is not JSON, with the parser's own error. */
function notJson(json: string): string {
  try {
    JSON.parse(json);
  } catch (error) {
    return `the nibfin-result block is not JSON (${(error as Error).message})`;
  }
  throw new Error(`${json} is JSON`);
}

/** A named text block holding `lines`. */
const text = (name: string, lines: readonly string[], fence = "```") =>
  [`${fence}nibfin-text ${name}`, ...lines, `${fence}nibfin-text-end ${name}`].join("\n");

function invalid(message: string, reason: string) {
  assert.throws(
    () => parseAgentResult(message, outcomes),
    (error: unknown) => {
      assert.ok(error instanceof StageError);
      assert.equal(error.code, "STAGE_RESULT_INVALID");
      assert.equal(
        error.message,
        `The agent result is invalid: ${reason}.\nFinal message:\n${message}`,
      );
      return true;
    },
  );
}

describe("parseAgentResult", () => {
  it("reads the last complete block", () => {
    const message = [
      block('{"outcome": "blocked", "reason": "old"}'),
      "Then:",
      block('{\r\n  "outcome": "done",\r\n  "note": "```"\r\n}'),
      "```nibfin-result",
      '{"outcome": "blocked"}',
    ].join("\n");
    assert.deepEqual(parseAgentResult(message, outcomes), {
      outcome: "done",
      note: "```",
    });
  });

  it("reads a block fenced with more than 3 backticks", () => {
    const message = block(
      '{"outcome": "done", "note": "```\\nx\\n```"}',
      "````nibfin-result",
      "````",
    );
    assert.deepEqual(parseAgentResult(message, outcomes), {
      outcome: "done",
      note: "```\nx\n```",
    });
  });

  it("keeps a longer block open past a shorter fence line", () => {
    const lines = ["````nibfin-result", '{"outcome": "done"}', "```", "````"];
    // Closing at ``` would read a valid result; the block runs on to ````.
    invalid(lines.join("\n"), notJson('{"outcome": "done"}\n```'));
  });

  for (const [name, message] of [
    ["no block", "All done."],
    ["two backticks", block('{"outcome":"done"}', "``nibfin-result", "``")],
    ["an opening line with more text", block('{"outcome":"done"}', "```nibfin-result x")],
    ["an indented opening line", block('{"outcome":"done"}', " ```nibfin-result")],
    ["another language", block('{"outcome":"done"}', "```json")],
    ["no closing line", '```nibfin-result\n{"outcome":"done"}\n``` '],
  ]) {
    it(`finds no result in ${name}`, () => {
      invalid(message, "no nibfin-result block");
    });
  }

  it("rejects text that is not JSON", () => {
    invalid(block("outcome: done"), notJson("outcome: done"));
    assert.match(notJson("outcome: done"), /not JSON \(.+\)$/);
  });

  for (const json of ["[1]", "null", '"done"']) {
    it(`rejects the JSON ${json}`, () => {
      invalid(block(json), "the nibfin-result block is not a JSON object");
    });
  }

  for (const json of ["{}", '{"outcome": "ready"}', '{"outcome": 1}']) {
    it(`rejects the outcome of ${json}`, () => {
      invalid(block(json), 'outcome must be one of "done", "blocked"');
    });
  }
});

describe("parseAgentResult with nibfin-text blocks", () => {
  const ref = (name: string) => JSON.stringify({ "nibfin-text": name });
  const shapeOutcomes = ["ready", "blocked"] as const;

  it("reads a Shape with bare quotes and backslashes verbatim", () => {
    const shape = ["## Goal", "", 'Show "after a refresh" and C:\\dir\\ and \\n as is.'];
    const message = [
      "Here is the Shape.",
      text("shape", shape),
      block(`{"outcome": "ready", "shape": ${ref("shape")}}`),
    ].join("\n");
    assert.deepEqual(parseAgentResult(message, shapeOutcomes), {
      outcome: "ready",
      shape: shape.join("\n"),
    });
  });

  it("keeps a bare fenced example inside a text block", () => {
    const body = ["Before", "```", "plain example", "```", "After"];
    const result = block(`{"outcome": "ready", "shape": ${ref("shape")}}`);
    const message = [text("shape", body), result];
    assert.deepEqual(parseAgentResult(message.join("\n"), shapeOutcomes), {
      outcome: "ready",
      shape: body.join("\n"),
    });
  });

  it("keeps longer fences, result openers and other closing lines as body", () => {
    const body = [
      "````ts",
      "const a = 1;",
      "````",
      "```nibfin-result",
      '{"outcome": "blocked"}',
      "```",
      "````nibfin-text-end x",
      "``nibfin-text-end x",
      " ```nibfin-text-end x",
      "```nibfin-text-end x ",
    ];
    const message = [text("x", body), block(`{"outcome": "done", "note": ${ref("x")}}`)];
    assert.deepEqual(parseAgentResult(message.join("\r\n"), outcomes), {
      outcome: "done",
      note: body.join("\n"),
    });
  });

  it("does not take a result block inside a text block as the result", () => {
    const body = ["```nibfin-result", '{"outcome": "done"}', "```"];
    invalid(text("x", body), "no nibfin-result block");
  });

  it("reads a text block with a longer fence and a four-backtick result block", () => {
    const message = [
      text("r", ["```", "a"], "````"),
      block(`{"outcome": "blocked", "reason": ${ref("r")}}`, "````nibfin-result", "````"),
    ].join("\n");
    assert.deepEqual(parseAgentResult(message, outcomes), {
      outcome: "blocked",
      reason: "```\na",
    });
  });

  it("resolves references nested in arrays and objects", () => {
    const message = [
      text("body-1", ['Issue "one"']),
      text("opt.a", ["Option \\a"]),
      block(
        JSON.stringify({
          outcome: "done",
          issues: [{ title: "t", body: { "nibfin-text": "body-1" } }],
          options: [{ "nibfin-text": "opt.a" }, "inline \"b\""],
          count: 2,
          flag: null,
        }),
      ),
    ].join("\n");
    assert.deepEqual(parseAgentResult(message, outcomes), {
      outcome: "done",
      issues: [{ title: "t", body: 'Issue "one"' }],
      options: ["Option \\a", 'inline "b"'],
      count: 2,
      flag: null,
    });
  });

  it("uses the last text block of a name", () => {
    const message = [
      text("r", ["old"]),
      text("r", ["new"]),
      block(`{"outcome": "blocked", "reason": ${ref("r")}}`),
    ].join("\n");
    assert.deepEqual(parseAgentResult(message, outcomes), {
      outcome: "blocked",
      reason: "new",
    });
  });

  it("reads an empty text block as an empty string", () => {
    const message = ["```nibfin-text e", "```nibfin-text-end e", block(
      `{"outcome": "done", "note": ${ref("e")}}`,
    )].join("\n");
    assert.deepEqual(parseAgentResult(message, outcomes), { outcome: "done", note: "" });
  });

  it("rejects a reference to a missing block", () => {
    const message = [text("a", ["x"]), block(`{"outcome": "done", "note": ${ref("b")}}`)];
    invalid(message.join("\n"), 'no nibfin-text block named "b"');
  });

  for (const reference of ['{"nibfin-text": "a", "x": 1}', '{"nibfin-text": 1}']) {
    it(`rejects the malformed reference ${reference}`, () => {
      const result = block(`{"outcome": "done", "note": ${reference}}`);
      const message = [text("a", ["x"]), result];
      invalid(
        message.join("\n"),
        'a nibfin-text reference must be an object whose only key is "nibfin-text" ' +
          "with a block name as its string value",
      );
    });
  }

  it("rejects a text block without its closing line", () => {
    const message = [
      "```nibfin-text shape",
      "## Goal",
      "```nibfin-text-end other",
      block(`{"outcome": "done", "note": ${ref("shape")}}`),
    ].join("\n");
    const reason =
      'nibfin-text block "shape" has no closing line ```nibfin-text-end shape';
    invalid(message, reason);
  });

  it("rejects a stray closing line", () => {
    const message = [
      text("shape", ["Quote:"]),
      "```nibfin-text-end shape",
      block(`{"outcome": "done", "note": ${ref("shape")}}`),
    ].join("\n");
    invalid(message, 'stray closing line for nibfin-text block "shape"');
  });

  it("keeps a closing line inside a result block as its body", () => {
    const message = block('{"outcome": "done", "note": "x"}\n```nibfin-text-end x');
    invalid(message, notJson('{"outcome": "done", "note": "x"}\n```nibfin-text-end x'));
  });
});

describe("fencedBlocks", () => {
  it("still closes a block at a bare fence line", () => {
    const body = ["```nibfin-script", "a", "```", "b", "```"].join("\n");
    assert.deepEqual(fencedBlocks(body, "nibfin-script"), ["a"]);
  });

  it("does not treat nibfin-text lines specially", () => {
    const body = ["```nibfin-text x", "```nibfin-script", "a", "```"].join("\n");
    assert.deepEqual(fencedBlocks(body, "nibfin-script"), ["a"]);
  });
});

describe("resultFormat", () => {
  it("describes text blocks the same way for every role", () => {
    const format = resultFormat(['{"outcome": "done"}'], "Note.");
    assert.ok(format.includes('{"nibfin-text": "<name>"}'));
    assert.ok(format.includes("```nibfin-text-end <name>"));
    const objects = format.indexOf('\n{"outcome": "done"}\n');
    const texts = format.indexOf("\nAny string value may be written");
    assert.ok(objects > 0 && objects < texts && texts < format.indexOf("\nNote."));
  });

  it("gives an example that parses", () => {
    const format = resultFormat([], "");
    const example = format.slice(format.indexOf("```nibfin-text reason"), -2).trim();
    assert.deepEqual(parseAgentResult(example, outcomes), {
      outcome: "blocked",
      reason: 'The "build" step fails:\n```\nerror: \\d is not allowed\n```',
    });
  });
});

describe("textField", () => {
  it("returns a non-empty string", () => {
    assert.equal(textField({ reason: "x" }, "reason", "m"), "x");
  });

  for (const value of [undefined, "", "  ", 3]) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      assert.throws(() => textField({ reason: value }, "reason", "m"), {
        code: "STAGE_RESULT_INVALID",
        message:
          "The agent result is invalid: reason must be a non-empty string.\n" +
          "Final message:\nm",
      });
    });
  }
});
