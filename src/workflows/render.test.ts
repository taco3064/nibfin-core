import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { EtaFileResolutionError } from "eta";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { defaultTemplateDir, renderWorkflows, TemplateValueError } from "./render.ts";

const path = ".github/workflows/nibfin-e2e-notify.yml";

describe("renderWorkflows", () => {
  it("renders only the e2e notify, with no leftover tag or undefined value", () => {
    const files = renderWorkflows();
    assert.deepEqual(Object.keys(files), [path]);
    const content = files[path];
    assert.ok(!content.includes("<%") && !content.includes("%>"));
    assert.ok(!/\bundefined\b/.test(content));
    assert.ok(content.endsWith("\n") && !content.endsWith("\n\n"));
  });

  it("names the command and the template in the header", () => {
    assert.ok(
      renderWorkflows()[path].startsWith(
        "# Rendered by `nibfin render-workflows` from taco3064/nibfin-core\n" +
          "# templates/workflows/nibfin-e2e-notify.yml.eta. " +
          "Edit the template, not this file.\n" +
          "name: Nibfin · e2e notify\n",
      ),
    );
  });

  it("notifies nibfin-e2e through one step of Core's Action", () => {
    const content = renderWorkflows()[path];
    assert.ok(
      content.endsWith(
        "    if: contains(github.event.issue.labels.*.name, 'delivered')\n" +
          "    runs-on: ubuntu-24.04\n" +
          "    timeout-minutes: 5\n" +
          "    steps:\n" +
          "      - name: Dispatch to nibfin-e2e\n" +
          "        uses: taco3064/nibfin-core/action@main\n" +
          "        with:\n" +
          "          command: repository-dispatch\n" +
          "          token: ${{ secrets.NIBFIN_GITHUB_TOKEN }}\n" +
          "          repository: taco3064/nibfin-e2e\n" +
          "          event-type: issue-delivered\n" +
          "          payload: >-\n" +
          '            {"repository": ${{ toJSON(github.repository) }},\n' +
          '            "issue": ${{ github.event.issue.number }}}\n',
      ),
    );
    assert.equal(content.split("uses: ").length, 2);
    for (const part of ["run: |", "gh api", "sleep", "attempt", "env:"]) {
      assert.ok(!content.includes(part), part);
    }
  });
});

describe("workflow template", () => {
  it("holds no Eta delimiter outside an Eta tag", async () => {
    const file = join(defaultTemplateDir, "nibfin-e2e-notify.yml.eta");
    const literal = (await readFile(file, "utf8")).replace(/<%[\s\S]*?%>/g, "");
    assert.ok(!literal.includes("<%") && !literal.includes("%>"));
  });
});

describe("renderWorkflows template errors", () => {
  let views: string;
  before(async () => {
    views = await makeTempDir("workflow-templates-");
  });
  after(() => rm(views, { recursive: true, force: true }));

  const template = (text: string) =>
    writeFile(join(views, "nibfin-e2e-notify.yml.eta"), text);

  it("fails on a missing template", () => {
    assert.throws(() => renderWorkflows(views), EtaFileResolutionError);
  });

  it("fails on a value that is not set", async () => {
    await template("uses: <%~ it.actionUse %>\n");
    assert.throws(() => renderWorkflows(views), TemplateValueError);
  });

  it("fails on a missing fragment", async () => {
    await template('<%~ include("/fragments/missing.eta", it) -%>\n');
    assert.throws(() => renderWorkflows(views), EtaFileResolutionError);
  });
});
