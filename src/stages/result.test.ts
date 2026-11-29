import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRecord, type JsonRecord } from "../agent/json.ts";
import { acceptorRole, writerRole } from "./deliver-roles.ts";
import { repairRole } from "./repair-roles.ts";
import {
  checkResult,
  choice,
  fencedBlocks,
  flag,
  isAbsent,
  nullableObject,
  objects,
  ResultCheckError,
  type ResultDefinition,
  resultInstructions,
  resultSchema,
  text,
  textField,
  textList,
  texts,
} from "./result.ts";
import { reviewerRole } from "./review-roles.ts";
import { investigationRole, planRole } from "./scope-roles.ts";
import { shapeAuthorRole, shapeChoiceRole, shapeValidatorRole } from "./shape-roles.ts";

const roles = [
  investigationRole,
  planRole,
  shapeAuthorRole,
  shapeValidatorRole,
  shapeChoiceRole,
  writerRole,
  acceptorRole,
  reviewerRole,
  repairRole,
];

/** A definition with one field of each kind. */
const sample: ResultDefinition<"full" | "bare"> = {
  outcomes: {
    full: {
      required: ["title", "tags", "level", "items"],
      optional: ["extra", "report"],
    },
    bare: { required: [] },
  },
  fields: {
    title: text("The title."),
    tags: texts("The tags."),
    level: choice(["low", "high"], "The level.", true),
    items: objects({ name: text("The name."), done: flag("Done.") }, "The items."),
    extra: text("Anything else."),
    report: nullableObject({ body: text("The body.") }, "The report."),
  },
  note: "The note.",
};

const full = {
  outcome: "full",
  title: "T",
  tags: ["a"],
  level: "low",
  items: [{ name: "n", done: false }],
};

function rejects(value: unknown, pattern: RegExp, definition = sample) {
  assert.throws(
    () => checkResult(definition, value),
    (error: unknown) => {
      assert.ok(error instanceof ResultCheckError);
      assert.match(error.reason, pattern);
      assert.equal(error.message, `The agent result is invalid: ${error.reason}`);
      return true;
    },
  );
}

/** Every object schema in `schema`, at any depth. */
function objectSchemas(schema: unknown): JsonRecord[] {
  if (Array.isArray(schema)) {
    return schema.flatMap(objectSchemas);
  }
  if (!isRecord(schema)) {
    return [];
  }
  const own = schema.type === "object" ? [schema] : [];
  return [...own, ...Object.values(schema).flatMap(objectSchemas)];
}

/** Every property schema in `schema`, at any depth. */
function propertySchemas(schema: unknown): Array<[string, JsonRecord]> {
  return objectSchemas(schema).flatMap((object) =>
    Object.entries(object.properties as Record<string, JsonRecord>),
  );
}

/** The nesting depth of `schema`: objects and arrays each add a level. */
function depth(schema: unknown): number {
  if (!isRecord(schema)) {
    return 0;
  }
  const nested = [
    ...Object.values((schema.properties ?? {}) as Record<string, unknown>),
    schema.items,
    ...((schema.anyOf ?? []) as unknown[]),
  ];
  const own = schema.type === "object" || schema.type === "array" ? 1 : 0;
  return own + Math.max(0, ...nested.map(depth));
}

/** The schema's complexity, counted as the providers' documented limits count it. */
function complexity(schema: JsonRecord) {
  const properties = propertySchemas(schema);
  const enums = properties.flatMap(([, property]) => (property.enum ?? []) as unknown[]);
  return {
    unions: properties.filter(
      ([, property]) => "anyOf" in property || Array.isArray(property.type),
    ).length,
    optional: objectSchemas(schema).reduce((count, object) => {
      const required = new Set(object.required as string[]);
      const keys = Object.keys(object.properties as JsonRecord);
      return count + keys.filter((key) => !required.has(key)).length;
    }, 0),
    depth: depth(schema),
    properties: properties.length,
    enumValues: enums.length,
    characters:
      properties.reduce((count, [name]) => count + name.length, 0) +
      enums.reduce<number>((count, value) => count + String(value).length, 0),
  };
}

describe("resultSchema", () => {
  it("builds a strict schema with every field required", () => {
    const schema = resultSchema(sample);
    assert.deepEqual(schema.required, [
      "outcome",
      "title",
      "tags",
      "level",
      "items",
      "extra",
      "report",
    ]);
    const properties = schema.properties as Record<string, JsonRecord>;
    assert.deepEqual(properties.outcome, {
      type: "string",
      description: "The outcome of this run.",
      enum: ["full", "bare"],
    });
    assert.deepEqual(properties.level, {
      type: ["string", "null"],
      description: "The level.",
      enum: ["low", "high", null],
    });
    assert.deepEqual(properties.tags, {
      type: "array",
      description: "The tags.",
      items: { type: "string" },
    });
    assert.deepEqual(properties.report, {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["body"],
          properties: { body: { type: "string", description: "The body." } },
          description: "The report.",
        },
        { type: "null" },
      ],
    });
    const items = properties.items.items as JsonRecord;
    assert.deepEqual(items.required, ["name", "done"]);
    assert.deepEqual((items.properties as JsonRecord).done, {
      type: "boolean",
      description: "Done.",
    });
  });

  for (const role of roles) {
    it(`keeps the ${role.name} schema within both providers' strict rules`, () => {
      const schema = resultSchema(role.result);
      assert.equal(schema.type, "object");
      assert.equal("anyOf" in schema, false);
      for (const object of objectSchemas(schema)) {
        assert.equal(object.additionalProperties, false);
        assert.deepEqual(object.required, Object.keys(object.properties as JsonRecord));
      }
      for (const [name, property] of propertySchemas(schema)) {
        if (Array.isArray(property.type)) {
          // A nullable enum lists null, since enum applies whatever type says.
          assert.deepEqual(property.type, ["string", "null"], name);
          assert.ok((property.enum as unknown[]).includes(null), name);
        }
        if ("anyOf" in property) {
          const [object, none] = property.anyOf as JsonRecord[];
          assert.equal(object.type, "object", name);
          assert.deepEqual(none, { type: "null" }, name);
        }
        if (property.type === "string" || property.type === "array") {
          assert.equal(Array.isArray(property.type), false, name);
        }
        assert.equal("minLength" in property, false, name);
      }
      const properties = schema.properties as Record<string, JsonRecord>;
      assert.equal(properties.outcome.type, "string");
      if ("class" in properties) {
        assert.equal(properties.class.type, "string");
      }
    });

    it(`keeps the ${role.name} schema within the documented complexity limits`, () => {
      const counted = complexity(resultSchema(role.result));
      assert.ok(counted.unions <= 1, `${counted.unions} union-typed parameters`);
      assert.ok(counted.unions <= 16);
      assert.equal(counted.optional, 0);
      assert.ok(counted.depth <= 10, `depth ${counted.depth}`);
      assert.ok(counted.properties <= 5000);
      assert.ok(counted.enumValues <= 1000);
      assert.ok(counted.characters <= 120_000);
    });
  }

  it("counts one union for Plan and Repair and none elsewhere", () => {
    const unions = roles.map((role) => complexity(resultSchema(role.result)).unions);
    assert.deepEqual(unions, [0, 1, 0, 0, 0, 0, 0, 0, 1]);
    assert.equal(complexity(resultSchema(planRole.result)).depth, 4);
  });
});

describe("resultInstructions", () => {
  it("asks for the structured output and lists outcomes, fields and the note", () => {
    const instructions = resultInstructions(sample);
    assert.match(instructions, /^Return your result through the structured output/);
    assert.match(instructions, /not in your message text/);
    assert.match(instructions, /write "" for a text, \[\] for a list and null/);
    assert.ok(
      instructions.includes(
        '- "full": `title`, `tags`, `level`, `items`; `extra`, `report` may be empty',
      ),
    );
    assert.ok(instructions.includes('- "bare": no other field'));
    assert.ok(instructions.includes("- `title` (text): The title."));
    assert.ok(instructions.includes("- `tags` (list of texts): The tags."));
    assert.ok(
      instructions.includes('- `level` (one of "low", "high", or null): The level.'),
    );
    assert.ok(instructions.includes("- `items` (list of objects): The items."));
    assert.ok(instructions.includes("  - `done` (true or false): Done."));
    assert.ok(instructions.includes("- `report` (object or null): The report."));
    assert.ok(instructions.includes("  - `body` (text): The body."));
    assert.ok(instructions.endsWith("\n\nThe note."));
  });

  it("has no hand-written result format left in any role", () => {
    for (const role of roles) {
      const instructions = resultInstructions(role.result);
      assert.equal(instructions.includes("nibfin-result"), false, role.name);
      assert.equal(instructions.includes("nibfin-text"), false, role.name);
    }
  });
});

describe("isAbsent", () => {
  it("counts a missing key, null, an empty or blank string and [] as absent", () => {
    for (const value of [undefined, null, "", "  \n", []]) {
      assert.equal(isAbsent(value), true, JSON.stringify(value));
    }
  });

  it("counts content as present", () => {
    for (const value of ["x", ["x"], false, 0, {}]) {
      assert.equal(isAbsent(value), false, JSON.stringify(value));
    }
  });
});

describe("checkResult", () => {
  it("returns the value with every absent field left out", () => {
    const value = { ...full, extra: "", report: null };
    assert.deepEqual(checkResult(sample, value), full);
    const extra = { ...full, extra: "x" };
    assert.deepEqual(checkResult(sample, extra), extra);
  });

  it("accepts unused fields with each absent value", () => {
    for (const absent of [undefined, null, "", "  \n", []]) {
      const value = { outcome: "bare", title: absent, tags: absent, level: absent };
      assert.deepEqual(checkResult(sample, value), { outcome: "bare" });
    }
  });

  it("rejects an unused field with content and names it", () => {
    rejects({ outcome: "bare", title: "x" }, /^title is not used by outcome "bare"$/);
    rejects({ outcome: "bare", tags: ["x"] }, /^tags is not used by outcome "bare"$/);
  });

  it("rejects a value that is not an object", () => {
    for (const value of [undefined, "x", [], 1]) {
      rejects(value, /^the result is not a JSON object$/);
    }
  });

  it("rejects an outcome outside the definition", () => {
    rejects({ outcome: "other" }, /^outcome must be one of "full", "bare"$/);
    rejects({}, /^outcome must be one of/);
  });

  it("rejects unknown keys at any level", () => {
    rejects({ outcome: "bare", note: "x" }, /^unknown field "note"$/);
    rejects({ outcome: "bare", constructor: "x" }, /^unknown field "constructor"$/);
    const items = [{ name: "n", done: true, size: 1 }];
    rejects({ ...full, items }, /^items\[0\] has the unknown field "size"$/);
    rejects({ ...full, report: { body: "b", x: 1 } }, /^report has the unknown/);
  });

  it("rejects a wrong type", () => {
    rejects({ ...full, title: 3 }, /^title must be a string$/);
    rejects({ ...full, tags: "a" }, /^tags must be a list of strings$/);
    rejects({ ...full, tags: [1] }, /^tags must be a list of strings$/);
    rejects({ ...full, level: "mid" }, /^level must be one of "low", "high"$/);
    rejects({ ...full, level: 1 }, /^level must be one of/);
    rejects({ ...full, items: [1] }, /^items must be a list of objects$/);
    rejects({ ...full, items: "x" }, /^items must be a list of objects$/);
    const done = [{ name: "n", done: "no" }];
    rejects({ ...full, items: done }, /^items\[0\]\.done must be true or false$/);
    rejects({ ...full, items: [{ name: 1 }] }, /^items\[0\]\.name must be a string$/);
    rejects({ ...full, report: "x" }, /^report must be an object or null$/);
    rejects({ ...full, report: { body: 2 } }, /^report\.body must be a string$/);
  });

  it("rejects a required field that is absent", () => {
    for (const title of [undefined, null, "", " "]) {
      rejects({ ...full, title }, /^title is required for outcome "full"$/);
    }
    rejects({ ...full, tags: [] }, /^tags is required for outcome "full"$/);
  });

  it("leaves absent values inside list items to the role's parser", () => {
    const items = [{ name: "", done: true }];
    assert.deepEqual(checkResult(sample, { ...full, items }).items, items);
  });
});

describe("textField and textList", () => {
  it("returns a non-empty string", () => {
    assert.equal(textField({ reason: "Why" }, "reason"), "Why");
    for (const value of [undefined, "", "  ", 3]) {
      assert.throws(
        () => textField({ reason: value }, "reason"),
        /reason must be a non-empty string/,
      );
    }
  });

  it("returns a list of non-empty strings, absent read as empty", () => {
    assert.deepEqual(textList({ tags: ["a"] }, "tags", false), ["a"]);
    assert.deepEqual(textList({}, "tags", true), []);
    assert.throws(() => textList({}, "tags", false), /tags must be a non-empty list of/);
    assert.throws(() => textList({ tags: [" "] }, "tags", true), /tags must be a list/);
    assert.throws(() => textList({ tags: "a" }, "tags", true), /tags must be a list/);
  });
});

describe("fencedBlocks", () => {
  it("still closes a block at a bare fence line", () => {
    const body = ["```nibfin-script", "a", "```", "b", "```"].join("\n");
    assert.deepEqual(fencedBlocks(body, "nibfin-script"), ["a"]);
  });

  it("keeps a longer block open past a shorter fence line", () => {
    const body = ["````nibfin-script", "a", "```", "b", "````"].join("\n");
    assert.deepEqual(fencedBlocks(body, "nibfin-script"), ["a\n```\nb"]);
  });
});
