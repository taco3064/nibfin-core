// The server instructions of `initialize`: within the length clients keep, the same
// with and without a sign-in.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { body, call, harness, rpc, signedIn } from "./fake-mcp.test.ts";
import { instructions } from "./mcp-instructions.ts";
import { pluginPage } from "./user-steps.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

describe("the server instructions", () => {
  it("are answered to initialize, the same with and without a sign-in", async () => {
    const h = harness();
    const { access } = await signedIn(h);
    const told = async (response: Response) =>
      ((await body(response)).result as { instructions: string }).instructions;
    const anonymous = await h.send("/mcp",
      { method: "POST", body: JSON.stringify(call("initialize")) });
    assert.equal(await told(anonymous), instructions);
    assert.equal(await told(await rpc(h, access, call("initialize"))), instructions);
  });

  it("say that a Proposal is not needed to start, and when to write one first", () => {
    assert.match(instructions, /can start without a Proposal/);
    assert.match(instructions, /can also be written later/);
    assert.match(instructions,
      /first is recommended for longer development, or when many Issues are planned/);
    assert.match(instructions, /spec is kept elsewhere.*skip the Proposal/);
  });

  it("give the order and what to say up front, in at most 2,000 characters", () => {
    assert.ok(instructions.length <= 2000, `${instructions.length}`);
    const order = ["Nibfin App", "`init` runs in this chat", "Station:", "First Issue"]
      .map((part) => instructions.indexOf(part));
    assert.ok(order.every((at) => at >= 0));
    assert.deepEqual(order, order.toSorted((a, b) => a - b));
    assert.match(instructions, /^These notes apply only when/);
    assert.match(instructions, /machine that stays on, with `gh` and Podman/);
    assert.match(instructions,
      /signs in to Claude and then authorizes the Nibfin App a second time/);
    assert.match(instructions, /Both are separate from the sign-in of this connector/);
    assert.ok(instructions.includes(pluginPage));
    assert.match(instructions, /Every confirmation a tool asks for still applies/);
    assert.doesNotMatch(instructions, /\bR\d+\.\d+\b/);
  });
});
