import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ownerHelpers } from "./owner-helpers.ts";

const root = await mkdtemp(join(tmpdir(), "owner-helpers-"));
after(() => rm(root, { recursive: true, force: true }));
const file = join(root, "helpers");

describe("ownerHelpers", () => {
  it("leaves a helper the owner has not set empty", () => {
    const { settings } = ownerHelpers(["a", "b"], { b: "" }, {}, file);
    assert.deepEqual(settings, { a: "", b: "" });
  });

  it("gives a helper the run's own values and nothing inherited", async () => {
    const command = "echo \"$OWNER|${NODE_OPTIONS-}|${SHELLOPTS-}|$0\";" +
      " echo \"$CLAUDE_CODE_PROXY_URL\"";
    const { settings, script } = ownerHelpers(
      ["apiKeyHelper", "proxyAuthHelper"],
      { apiKeyHelper: command, proxyAuthHelper: "echo other" },
      { OWNER: "it's $HOME", "BASH_FUNC_x%%": "() { :; }", EMPTY: undefined },
      file,
    );
    await writeFile(file, script);
    const output = execFileSync("/bin/sh", ["-c", settings.apiKeyHelper], {
      env: {
        NODE_OPTIONS: "--planted", SHELLOPTS: "xtrace", OWNER: "planted",
        CLAUDE_CODE_PROXY_URL: "http://proxy",
      },
      encoding: "utf8",
    });
    assert.equal(output, `it's $HOME|||${file}\nhttp://proxy\n`);
    assert.ok(!script.includes("BASH_FUNC"));
  });
});
