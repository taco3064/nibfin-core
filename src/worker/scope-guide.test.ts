// The planning guide of a bundle, with and without the texts the image build inserts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { scopeGuide } from "./scope-guide.ts";

const globals = globalThis as {
  NIBFIN_BUILD?: string;
  NIBFIN_SCOPE_SKILL?: string;
  NIBFIN_SHAPE_SKILL?: string;
};
const skill = (name: string) =>
  readFileSync(new URL(`../../skills/${name}/SKILL.md`, import.meta.url), "utf8");
const base64 = (text: string) => Buffer.from(text).toString("base64");
const notBundled = { status: 503, code: "GUIDE_NOT_BUNDLED" };

afterEach(() => {
  delete globals.NIBFIN_BUILD;
  delete globals.NIBFIN_SCOPE_SKILL;
  delete globals.NIBFIN_SHAPE_SKILL;
});

describe("the planning guide", () => {
  it("is the Scope skill and the Investigation section of the bundled texts", () => {
    globals.NIBFIN_SCOPE_SKILL = base64(skill("scope"));
    globals.NIBFIN_SHAPE_SKILL = base64(skill("shape"));
    const guide = scopeGuide() as Record<string, string | null>;
    assert.equal(guide.scope_skill, skill("scope"));
    const section = guide.shape_investigation!;
    assert.ok(section.startsWith("## Investigation for Scope\n"));
    assert.ok(skill("shape").includes(`${section}\n## Development eligibility`));
    assert.match(guide.writing_rules!, /never reuse or renumber/i);
    assert.match(guide.chat_steps!, /PLAN_READY/);
    assert.match(guide.chat_steps!, /impact/);
    assert.match(guide.chat_steps!, /every repository/);
    assert.equal(guide.build, null);
    globals.NIBFIN_BUILD = "abc";
    assert.equal((scopeGuide() as { build: string }).build, "abc");
  });

  it("takes a section that ends the text", () => {
    globals.NIBFIN_SCOPE_SKILL = base64("規劃");
    globals.NIBFIN_SHAPE_SKILL = base64("# S\n## Investigation for Scope\n查");
    const guide = scopeGuide() as Record<string, string>;
    assert.equal(guide.scope_skill, "規劃");
    assert.equal(guide.shape_investigation, "## Investigation for Scope\n查");
  });

  it("is refused rather than partial", () => {
    assert.throws(scopeGuide, notBundled);
    globals.NIBFIN_SCOPE_SKILL = base64("scope");
    assert.throws(scopeGuide, notBundled);
    globals.NIBFIN_SHAPE_SKILL = base64("no such section");
    assert.throws(scopeGuide, notBundled);
    delete globals.NIBFIN_SCOPE_SKILL;
    globals.NIBFIN_SHAPE_SKILL = base64("## Investigation for Scope");
    assert.throws(scopeGuide, notBundled);
  });
});
