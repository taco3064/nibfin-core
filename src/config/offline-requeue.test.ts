import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { offlineRequeueOf } from "./offline-requeue.ts";

describe("offlineRequeueMinutes", () => {
  it("reads a whole number of minutes, 1 or more", () => {
    for (const minutes of [1, 5, 60, 1440, Number.MAX_SAFE_INTEGER]) {
      const text = JSON.stringify({ offlineRequeueMinutes: minutes });
      assert.deepEqual(offlineRequeueOf(text), { minutes });
    }
  });

  it("is 60 minutes when the file sets none", () => {
    assert.deepEqual(offlineRequeueOf("{}"), { minutes: 60 });
    assert.deepEqual(offlineRequeueOf('{"tools": 1}'), { minutes: 60 });
  });

  it("is used beside other mistakes in the file", () => {
    const text = '{"offlineRequeueMinutes": 5, "skills": {"nope": 1}, "other": true}';
    assert.deepEqual(offlineRequeueOf(text), { minutes: 5 });
  });

  it("refuses any other value", () => {
    const values = ["0", "-1", "1.5", '"5"', "null", "true", "[]", "{}", "1e400"];
    for (const value of [...values, "9007199254740992"]) {
      const text = `{"offlineRequeueMinutes": ${value}}`;
      assert.deepEqual(offlineRequeueOf(text), { problem: "OFFLINE_REQUEUE_INVALID" });
    }
  });

  it("names a file that is no JSON object, without its content", () => {
    for (const text of ["", '{"a": secretvalue}', "﻿{}"]) {
      assert.deepEqual(offlineRequeueOf(text), { problem: "CONFIG_NOT_JSON" });
    }
    for (const text of ["[]", "null", "5", '"x"']) {
      assert.deepEqual(offlineRequeueOf(text), { problem: "CONFIG_NOT_OBJECT" });
    }
  });
});
