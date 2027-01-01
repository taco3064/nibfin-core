// The step `next_steps` gives a user who has not registered any repository.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  checks,
  next,
  ok,
  started,
  type World,
  kinds,
} from "./fake-next.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const accepted = ok({ slug: "nibfin", permissions: {}, events: [] });
const nothing = { mine: { repos: [], hosts: [] } };

async function start(world: World) {
  const found = await next(await started({ slug: accepted, ...world }));
  assert.deepEqual(kinds(found), ["start"]);
  assert.equal(found.actions[0].rank, 1);
  assert.match(found.actions[0].reason, /`setup` lists all the steps left/);
  assert.doesNotMatch(found.actions[0].draft, /Claude Code/);
  return found.actions[0].draft;
}

describe("next_steps: a user with no registered repository", () => {
  it("gets the install link when the App is nowhere", async () => {
    const draft = await start({ installs: [] });
    assert.match(draft, /install the Nibfin App on ann/);
    assert.match(draft, /apps\/nibfin\/installations\/new/);
  });

  it("runs init in this chat, their own installation first", async () => {
    const draft = await start({
      installs: [[41, "acme"], [42, "ann"]],
      objects: { 41: nothing, 42: nothing },
    });
    assert.match(draft, /^Run `init` in this chat for a repository of ann:/);
    assert.match(draft, /shows its plan first/);
    assert.match(draft, /installed on: ann, acme\./);
  });

  it("accepts what waits when every installation waits", async () => {
    const draft = await start({
      slug: ok({ slug: "nibfin", permissions: { issues: "write" }, events: [] }),
      installs: [[43, "beta"], [41, "acme"]],
      objects: { 41: nothing, 43: nothing },
    });
    assert.match(draft, /asks for on acme/);
    assert.match(draft, /settings\/installations\/41/);
  });

  it("asks only an organization to accept the Members permission", async () => {
    const slug = ok({ slug: "nibfin", permissions: { members: "read" }, events: [] });
    const personal = await start({ slug, objects: { 42: nothing } });
    assert.match(personal, /^Run `init` in this chat for a repository of ann:/);
    const organization = await start(
      { slug, installs: [[41, "acme"]], objects: { 41: nothing } });
    assert.match(organization, /asks for on acme/);
    assert.match(organization, /settings\/installations\/41/);
  });

  it("names a failed read of the App, with no action", async () => {
    for (const world of [
      { slug: { status: 500 }, objects: { 42: nothing } },
      { installs: [], outOfRoom: (path: string) => path === "/app" },
    ] satisfies World[]) {
      const found = await next(await started(world));
      assert.deepEqual(found.actions, []);
      assert.deepEqual(checks(found), ["start"]);
      assert.equal(found.nothing_to_do, false);
    }
  });
});
