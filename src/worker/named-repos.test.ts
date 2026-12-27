// The pure rules of a station limited to repositories (`named-repos.ts`).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { holdsRepo, servesRepo } from "./named-repos.ts";

const list = [{ id: 1, repo: "Acme/App" }, { id: 2, repo: "acme/lib" }];

describe("holdsRepo", () => {
  it("lets the ids of the registrations decide", () => {
    assert.ok(holdsRepo(list, "acme/renamed", [1]));
    assert.ok(holdsRepo(list, "acme/renamed", [9, undefined, 2]));
    // Another repository that took a listed name over is not held.
    assert.ok(!holdsRepo(list, "acme/app", [9]));
  });

  it("takes the stored name, without case, when no registration has an id", () => {
    assert.ok(holdsRepo(list, "ACME/app", []));
    assert.ok(holdsRepo(list, "acme/app", [undefined]));
    assert.ok(!holdsRepo(list, "acme/other", []));
  });
});

describe("servesRepo", () => {
  it("needs the creator's registration with a listed id", () => {
    assert.ok(servesRepo(list, { repoId: 2 }));
    assert.ok(!servesRepo(list, { repoId: 3 }));
    assert.ok(!servesRepo(list, {}));
    assert.ok(!servesRepo(list, undefined));
  });
});
