// The view tools say what a model cannot tell from the field names: what the person
// view's run counts and an Issue's `state` mean, and that Accept has no job of its own
// and that its rejection does not show in a job's result.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import "./fake-cloudflare.test.ts";
import { body, call, harness } from "./fake-mcp.test.ts";

interface Listed {
  name: string;
  description: string;
  inputSchema: {
    properties: Record<string, { pattern?: string; description?: string }>;
  };
}

async function listed(name: string): Promise<Listed> {
  const answer = await harness().send("/mcp",
    { method: "POST", body: JSON.stringify(call("tools/list")) });
  const { result } = await body(answer) as { result: { tools: Listed[] } };
  return result.tools.find((tool) => tool.name === name)!;
}

describe("the view tools' descriptions", () => {
  it("say that Accept runs in deliver jobs, whose result hides rejections", async () => {
    const jobStage = (await listed("view_hosts")).inputSchema.properties.jobStage;
    assert.match(jobStage.description!,
      /Accept has no job of its own: it runs inside `deliver` jobs, so use `deliver`/);
    assert.match(jobStage.description!, new RegExp("A rejection by Accept does not " +
      "by itself fail the job, so these records do not show whether Accept rejected " +
      "work"));
    assert.equal(jobStage.pattern,
      "^(route|scope|shape|deliver|review|finish|repair|verify)$");
  });

  it("say what the person view's run counts are, and only there", async () => {
    const { description } = await listed("view_person");
    assert.match(description, new RegExp("`summary\\.runs` counts the listed Issues " +
      "by `latestRun` \\(`running`, `succeeded`, `failed`, `stopped`\\), not by their " +
      "`runs`; `complete` is false when not all Issues and jobs were read"));
    assert.doesNotMatch((await listed("view_repo")).description, /summary\.runs/);
  });

  it("say that an Issue's state is not whether it is open", async () => {
    for (const name of ["view_person", "view_repo"]) {
      assert.match((await listed(name)).description, new RegExp(
        "`state` in `summary\\.issues` is a `pending` Issue's exclusion state " +
        "\\(`repairing`, `choose`, `act`\\), not open or closed; null without " +
        "`pending` or when not read"), name);
    }
  });
});
