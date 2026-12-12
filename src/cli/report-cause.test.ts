import assert from "node:assert/strict";
import { lstat, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { IssueClosedError } from "../github/index.ts";
import { StageError } from "../stages/index.ts";
import { reportCause } from "./report-cause.ts";

function output() {
  const lines: string[] = [];
  const stream = { write: (text: string) => lines.push(text) };
  return { io: { stdout: stream, stderr: stream }, lines };
}

describe("reportCause", () => {
  const issue = { owner: "acme", repo: "app", number: 1 };
  for (const cause of [
    new StageError("STAGE_BLOCKED", "blocked"),
    new IssueClosedError(issue),
  ]) {
    it(`writes ${cause.code} to the result file`, async () => {
      const file = join(await makeTempDir("cause-"), "result.json");
      await reportCause(output().io, { NIBFIN_RESULT_FILE: file }, cause);
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { code: cause.code });
    });
  }

  it("writes nothing without the variable or a cause code", async () => {
    const file = join(await makeTempDir("cause-"), "result.json");
    const { io, lines } = output();
    await reportCause(io, {}, new StageError("STAGE_BLOCKED", "blocked"));
    for (const cause of [new Error("none"), { code: "not a code" }, undefined]) {
      await reportCause(io, { NIBFIN_RESULT_FILE: file }, cause);
    }
    await assert.rejects(readFile(file), { code: "ENOENT" });
    assert.deepEqual(lines, []);
  });

  it("replaces what was planted at the path, following no link", async () => {
    const dir = await makeTempDir("cause-");
    const file = join(dir, "result.json");
    const target = join(dir, "target");
    await writeFile(target, "kept");
    await symlink(target, file);
    const cause = new StageError("STAGE_BLOCKED", "blocked");
    await reportCause(output().io, { NIBFIN_RESULT_FILE: file }, cause);
    assert.equal(await readFile(target, "utf8"), "kept");
    assert.ok((await lstat(file)).isFile());
    await reportCause(output().io, { NIBFIN_RESULT_FILE: file }, new Error("none"));
    await assert.rejects(readFile(file), { code: "ENOENT" });
  });

  it("only logs a failed write", async () => {
    const file = join(await makeTempDir("cause-"), "missing", "result.json");
    const { io, lines } = output();
    const cause = new StageError("STAGE_BLOCKED", "blocked");
    await reportCause(io, { NIBFIN_RESULT_FILE: file }, cause);
    assert.match(lines.join(""), /could not write the cause code: ENOENT/);
  });
});
