// The Worker-safe reader of the usage record against comments recorded from GitHub.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parseUsageRecord } from "./usage-record.ts";

const recorded = (name: string) =>
  readFileSync(new URL(`../worker/testdata/usage/${name}.md`, import.meta.url), "utf8");

/** The record as Core's own `Buffer` would decode it. */
const buffered = (body: string): unknown => {
  const encoded = /usage-data:(\S+) -->/.exec(body)![1];
  return JSON.parse(Buffer.from(encoded, "base64url").toString());
};

const comment = (json: string) => {
  const record = Buffer.from(json).toString("base64url");
  return `<!-- nibfin:usage -->\n\n<!-- usage-data:${record} -->`;
};

describe("parseUsageRecord", () => {
  it("reads recorded usage comments as `Buffer` would", () => {
    for (const name of ["usage-1091", "usage-1099"]) {
      const body = recorded(name);
      const entries = parseUsageRecord(body);
      assert.ok(entries !== undefined && entries.length > 0, name);
      assert.deepEqual(entries, buffered(body));
      assert.deepEqual(parseUsageRecord(`${body.replaceAll("\n", "\r\n")}\r\n`), entries);
    }
  });

  it("decodes text past ASCII as UTF-8, and a lone last character as nothing", () => {
    const entry = {
      job: "j", stage: "deliver", role: "writer", runs: 1, total: {}, retries: 0,
      retry: {}, used: [], partial: false, keys: [], note: "節省 ﻿",
    };
    const body = comment(JSON.stringify([entry]));
    assert.deepEqual(parseUsageRecord(body), [entry]);
    const ascii = comment("[] ");
    assert.deepEqual(parseUsageRecord(ascii), []);
    assert.deepEqual(parseUsageRecord(ascii.replace(/ -->$/, "A -->")), []);
  });

  it("reads no record it cannot decode or validate", () => {
    for (const body of [
      "<!-- nibfin:usage -->",
      "<!-- nibfin:usage -->\n\n<!-- usage-data:!!! -->",
      comment("not JSON"),
      comment("{}"),
      comment('[{"job":"j"}]'),
    ]) {
      assert.equal(parseUsageRecord(body), undefined, body);
    }
  });
});
