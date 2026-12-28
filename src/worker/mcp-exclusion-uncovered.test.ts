// What the `exclusion` tool says of a stop with a current comment that no repair record
// covers: one next step that fits the comment, and an older record marked as such.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { stopLine } from "../stages/cause-format.ts";
import { optionsRecordBody } from "../stages/fake-choice.test.ts";
import { formatRepairRecord, pendingDigest } from "../stages/repair-record.ts";
import { exclusionRead } from "./exclusion.ts";
import { FakeGitHub } from "./fake-exclusion.test.ts";
import { body, call, harness, rpc, signedIn } from "./fake-mcp.test.ts";
import { appConfig } from "./fake-worker.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const fixFirst =
  ["CONFIG_INVALID", "STAGE_IMAGE_BUILD_FAILED", "AGENT_LOGIN_PROTECTION_FAILED"];
const note = "Written before the current comment; it may not fit this stop.";

const pending = (code: string, stage: string[] = []) => [
  "<!-- nibfin:pending -->",
  "Nibfin stopped and needs a person.",
  "",
  `- Code: \`${code}\``,
  "- Run: https://example.test/runs/1",
  ...stage,
].join("\n");

const scopeRequest = (code: string) => [
  "<!-- nibfin:scope-request -->",
  stopLine(new Date("2026-11-28T00:00:00Z"), {
    code, run: undefined, temporary: false, reset: undefined,
  }),
  "Scope's text.",
].join("\n");

/** A record of another stop, so it covers none of the comments above. */
const oldRecord = (status: "repairing" | "needs-person", steps = true) =>
  `<!-- nibfin:repair -->\n${formatRepairRecord(
    { for: pendingDigest("earlier"), status, action: "advice", handled: [] },
    {
      category: "A", reason: "r", evidence: "e", done: "d",
      advice: status === "repairing" ? "None needed." : "Follow the steps below.",
      ...(steps ? { details: "### Steps\n\n1. Upgrade." } : {}),
    },
  )}`;

/** What `exclusion` and `GET /exclusion` answer for `o/r#7` with these comments. */
async function read(change: (github: FakeGitHub) => void) {
  const h = harness();
  const { access } = await signedIn(h);
  const github = new FakeGitHub();
  change(github);
  const signIn = h.deps.fetch;
  h.deps.fetch = (input, init) => {
    const path = new URL(input as string).pathname;
    return path === "/app" || path === "/user" || path.startsWith("/repos/")
      ? github.fetch(input, init)
      : signIn(input, init);
  };
  const answer = await body(await rpc(h, access, call("tools/call", {
    name: "exclusion",
    arguments: { repo: "o/r", issue: 7 },
  }))) as { result: { structuredContent: Record<string, unknown> } };
  const url = "https://w.example/exclusion?repo=o/r&issue=7";
  const request = new Request(url, { headers: { authorization: "Bearer ghu_me" } });
  const routed = await exclusionRead(github, appConfig, request);
  return {
    found: answer.result.structuredContent,
    route: await routed.json() as Record<string, unknown>,
  };
}

const urlOf = (id: number) => `https://github.com/o/r/issues/7#issuecomment-${id}`;

/** The older record `record`, then the current comment `comment`. */
async function stoppedAgain(record: string | undefined, comment: string) {
  let recordUrl = "";
  let causeUrl = "";
  const answers = await read((github) => {
    if (record !== undefined) {
      recordUrl = urlOf(github.core(record));
    }
    causeUrl = urlOf(github.core(comment));
  });
  return { ...answers, recordUrl, causeUrl };
}

const fixStep = (url: string) =>
  `The comment that stopped the Issue names something to fix first: ${url}. Fix what ` +
  "it names, then run resume. Until it is fixed, the Issue stops again.";
const answerStep = (url: string) =>
  "No repair record covers this stop, so there are no steps to follow. Ask the user " +
  "for their answer in their own words and send it with the answer tool; the comment " +
  `that stopped the Issue is ${url}. If answer refuses because of a repair record, ` +
  "the user writes the same answer as a comment on the Issue on GitHub, then runs " +
  "resume.";
const olderLead = (url: string) =>
  `Nibfin's older repair record is at ${url}. It was written before the current ` +
  "comment and may not fit this stop. ";

/** The tool answers the route's fields, and `older_record` and `next` of its own. */
function assertRouteFields(
  found: Record<string, unknown>,
  route: Record<string, unknown>,
) {
  const own = ["older_record", "next"];
  assert.deepEqual(Object.keys(found).filter((key) => !own.includes(key)),
    Object.keys(route));
  assert.deepEqual([route.record, route.advice, route.steps, route.state],
    [null, "", [], "needs-person"]);
  assert.deepEqual([found.record, found.advice, found.steps, found.state],
    [null, "", [], "act"]);
}

describe("MCP exclusion: a current comment that no record covers", () => {
  it("names fixing the cause, not an answer, for the three codes", async () => {
    for (const code of fixFirst) {
      for (const comment of [pending(code), scopeRequest(code)]) {
        const { found, route, causeUrl } = await stoppedAgain(undefined, comment);
        assert.equal(found.next, fixStep(causeUrl), code);
        assert.ok(!("older_record" in found));
        assertRouteFields(found, route);
      }
    }
  });

  it("asks for an answer for any other code, or none", async () => {
    const quoted = `${pending("STAGE_BLOCKED")}\n\n\`\`\`text\n` +
      "- Code: `CONFIG_INVALID`\n```";
    const unnamed = `${pending("none")}\n\n\`\`\`text\n` +
      "- Code: `CONFIG_INVALID`\n```";
    for (const comment of [pending("STAGE_BLOCKED"), pending("none"), quoted, unnamed]) {
      const { found, route, causeUrl } = await stoppedAgain(undefined, comment);
      assert.equal(found.next, answerStep(causeUrl), comment);
      assert.ok(!("older_record" in found));
      assertRouteFields(found, route);
    }
  });

  it("shows an older record that asks a person, with its advice and steps", async () => {
    for (const [code, step] of [
      ["CONFIG_INVALID", fixStep],
      ["STAGE_IMAGE_BUILD_FAILED", fixStep],
      ["AGENT_LOGIN_PROTECTION_FAILED", fixStep],
      ["STAGE_BLOCKED", answerStep],
      ["none", answerStep],
    ] as const) {
      const { found, route, recordUrl, causeUrl } =
        await stoppedAgain(oldRecord("needs-person"), pending(code));
      assert.equal(found.next, olderLead(recordUrl) + step(causeUrl), code);
      assert.deepEqual(found.older_record, {
        url: recordUrl,
        note,
        advice: "Follow the steps below.",
        steps: [{ text: "Upgrade." }],
      });
      assert.ok(!("older_record" in route));
      assertRouteFields(found, route);
    }
  });

  it("leaves out advice and steps the older record lacks", async () => {
    const record = oldRecord("needs-person", false).replace(/\n- Advice: .*/, "");
    const { found, recordUrl } = await stoppedAgain(record, pending("STAGE_BLOCKED"));
    assert.deepEqual(found.older_record, { url: recordUrl, note });
  });

  it("shows only the URL of a record that waits for Nibfin or a choice", async () => {
    const failed = pending("STAGE_BLOCKED", ["- Stage: `repair`"]);
    for (const [record, comment] of [
      [oldRecord("repairing"), failed],
      [`<!-- nibfin:repair -->\n${optionsRecordBody(pendingDigest("earlier"))}`,
        pending("STAGE_BLOCKED")],
    ]) {
      const { found, recordUrl, causeUrl } = await stoppedAgain(record, comment);
      assert.deepEqual(found.older_record, { url: recordUrl, note });
      assert.equal(found.next, olderLead(recordUrl) + answerStep(causeUrl));
      assert.deepEqual(found.options, []);
      assert.doesNotMatch(JSON.stringify(found), /None needed/);
    }
  });

  it("does not call a record older that is not earlier than the comment", async () => {
    const at = "2026-11-28T00:05:00Z";
    for (const written of [at, "2026-11-28T00:06:00Z"]) {
      let causeUrl = "";
      const { found } = await read((github) => {
        causeUrl = urlOf(github.core(pending("STAGE_BLOCKED"), at));
        github.core(oldRecord("needs-person"), written);
      });
      assert.ok(!("older_record" in found), written);
      assert.equal(found.next, answerStep(causeUrl));
    }
  });

  it("ignores a repair comment of someone else, or one without a state", async () => {
    for (const add of [
      (github: FakeGitHub) => github.add(7, "me", oldRecord("needs-person")),
      (github: FakeGitHub) => github.core("<!-- nibfin:repair -->\nNo state."),
    ]) {
      const { found } = await read((github) => {
        add(github);
        github.core(pending("STAGE_BLOCKED"));
      });
      assert.ok(!("older_record" in found));
    }
  });
});
