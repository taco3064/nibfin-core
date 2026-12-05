import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { renderWorkflows } from "../workflows/index.ts";
import { capture } from "./fake-io.test.ts";
import { renderWorkflowsCommand } from "./render-workflows.ts";

describe("nibfin render-workflows", () => {
  it("prints the rendered files as one JSON object", async () => {
    const result = await capture(["render-workflows"]);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, `${JSON.stringify(renderWorkflows())}\n`);
    assert.deepEqual(Object.keys(JSON.parse(result.stdout) as object), [
      ".github/workflows/nibfin-e2e-notify.yml",
    ]);
  });

  const invalid: [string, string[], RegExp][] = [
    ["a removed option", ["--channel", "user"], /Unknown option '--channel'/],
    ["an unknown option", ["--force"], /Unknown option '--force'/],
    ["a positional argument", ["peer"], /Unexpected argument 'peer'/],
  ];
  for (const [name, args, message] of invalid) {
    it(`fails on ${name} with empty stdout`, async () => {
      const result = await capture(["render-workflows", ...args]);
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      assert.ok(result.stderr.startsWith("nibfin: ") && result.stderr.endsWith("\n"));
    });
  }
});

describe("renderWorkflowsCommand template errors", () => {
  let views: string;
  before(async () => {
    views = await makeTempDir("render-command-");
  });
  after(() => rm(views, { recursive: true, force: true }));

  it("fails with empty stdout when a template is missing", () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => err.push(text) },
    };
    assert.equal(renderWorkflowsCommand([], io, views), 1);
    assert.deepEqual(out, []);
    assert.match(
      err.join(""),
      /^nibfin: Could not find template: .*nibfin-e2e-notify\.yml\.eta\n$/,
    );
  });
});
