import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { alertOf } from "./codeql-alert.ts";

const sha = "a".repeat(40);

const instance = {
  ref: "refs/heads/main",
  commit_sha: "b".repeat(40),
  location: { path: "src/a.ts", start_line: 5 },
};

const delivery = (
  alert: Record<string, unknown> = {},
  more: Record<string, unknown> = {},
) => ({
  action: "created",
  ref: "refs/heads/main",
  commit_oid: sha.toUpperCase(),
  repository: { full_name: "acme/app", default_branch: "main" },
  alert: {
    number: 7,
    html_url: "https://github.com/acme/app/security/code-scanning/7",
    tool: { name: "CodeQL" },
    state: "open",
    dismissed_at: null,
    rule: { id: "js/x", severity: "error", security_severity_level: "high" },
    most_recent_instance: instance,
    ...alert,
  },
  ...more,
});

const raised = (value: unknown) => {
  const read = alertOf(value);
  assert.equal(read.kind, "raise");
  return read.kind === "raise" ? read.alert : assert.fail();
};

describe("a code scanning delivery", () => {
  it("is read for what the request lists", () => {
    assert.deepEqual(raised(delivery()), {
      number: 7,
      url: "https://github.com/acme/app/security/code-scanning/7",
      rule: "js/x",
      severity: "high",
      path: "src/a.ts",
      line: 5,
      commit: sha,
    });
  });

  it("takes the branch and commit of the instance when a reopening has none", () => {
    const value = delivery({}, {
      action: "reopened_by_user", ref: "", commit_oid: "",
    });
    assert.equal(raised(value).commit, "b".repeat(40));
    assert.equal(raised({ ...value, ref: null }).commit, "b".repeat(40));
  });

  it("keeps an alert with missing or unusable values as not given", () => {
    const value = delivery({
      html_url: "https://evil.example/",
      rule: null,
      state: null,
      most_recent_instance: null,
    }, { commit_oid: "not a sha" });
    assert.deepEqual(raised(value), {
      number: 7, url: null, rule: null, severity: null, path: null, line: null,
      commit: null,
    });
    const link = "https://github.com/a b";
    assert.equal(raised(delivery({ html_url: link })).url, null);
    assert.equal(raised(delivery({ html_url: 1 })).url, null);
  });

  it("keeps each value on one line of bounded length", () => {
    const value = delivery({
      rule: { id: "a\r\n<!-- x -->\u2028b", severity: "  " },
      most_recent_instance: { location: { path: "p".repeat(900), start_line: "1" } },
    });
    const alert = raised(value);
    assert.equal(alert.rule, "a <!-- x --> b");
    assert.equal(alert.severity, null);
    assert.equal(alert.path?.length, 500);
    assert.equal(alert.line, null);
  });

  it("ignores other tools, branches and dismissed or fixed alerts", () => {
    for (const value of [
      delivery({ tool: { name: "Scorecard" } }),
      delivery({ tool: null }),
      delivery({}, { ref: "refs/heads/other" }),
      delivery({}, { ref: "refs/pull/3/merge" }),
      delivery({ most_recent_instance: null }, { ref: "" }),
      delivery({}, { repository: {} }),
      delivery({ state: "dismissed" }),
      delivery({ state: "fixed" }),
      delivery({ dismissed_at: "2026-12-21T00:00:00Z" }),
    ]) {
      assert.deepEqual(alertOf(value), { kind: "ignore" });
    }
  });

  it("withdraws a dismissed alert by its number alone", () => {
    const value = { action: "closed_by_user", alert: { number: 7 } };
    assert.deepEqual(alertOf(value), { kind: "withdraw", number: 7 });
  });

  it("refuses a payload without a usable alert number", () => {
    for (const value of [null, {}, delivery({ number: "7" }), delivery({ number: 0 })]) {
      assert.throws(() => alertOf(value), { code: "WEBHOOK_PAYLOAD_INVALID" });
    }
  });
});
