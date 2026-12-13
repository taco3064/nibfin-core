import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ResultCheckError, resultInstructions } from "./result.ts";
import {
  investigationRole,
  parseInvestigationResult,
  parsePlanResult,
  type PlanContext,
  planRole,
} from "./scope-roles.ts";

const requestUrl = "https://github.com/acme/app/issues/1";
const reuseUrl = "https://github.com/acme/lib/issues/7";
const context: PlanContext = {
  requestUrl,
  repositories: new Set(["acme/app", "acme/lib"]),
  originUrls: new Set([reuseUrl]),
  rules: { rules: new Map() },
};

function invalid(run: () => unknown, pattern: RegExp) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ResultCheckError);
    assert.match(error.reason, pattern);
    return true;
  });
}

describe("scope role formats", () => {
  it("say the stage posts reason at the request repository's visibility", () => {
    for (const role of [investigationRole, planRole]) {
      assert.equal(role.readOnly, true);
      const instructions = resultInstructions(role.result);
      assert.match(instructions, /posts `reason` on the request as written/);
      assert.match(instructions, /An `internal` repository counts as private/);
    }
    assert.equal(investigationRole.skill, "shape");
    assert.equal(planRole.skill, "scope");
    assert.match(resultInstructions(planRole.result), /target repository's visibility/);
  });
});

describe("parseInvestigationResult", () => {
  it("reads each judgment", () => {
    assert.deepEqual(
      parseInvestigationResult(
        ({
          outcome: "feasible",
          reason: "Doable",
          repositories: ["acme/lib", "acme/lib", "acme/app"],
        }),
      ),
      { outcome: "feasible", reason: "Doable", repositories: ["acme/lib", "acme/app"] },
    );
    const covering = "https://github.com/acme/app/issues/3";
    for (const [value, read] of [
      [covering, covering],
      [null, null],
      ["", null],
      [undefined, null],
    ]) {
      assert.deepEqual(
        parseInvestigationResult({
          outcome: "already-covered",
          reason: "Done",
          covering: value,
          repositories: [],
        }),
        { outcome: "already-covered", reason: "Done", covering: read },
      );
    }
    for (const outcome of ["not-feasible", "needs-person"]) {
      assert.deepEqual(
        parseInvestigationResult(({ outcome, reason: "Why" })),
        { outcome, reason: "Why" },
      );
    }
  });

  it("rejects missing reasons, repositories and bad covering URLs", () => {
    invalid(
      () => parseInvestigationResult(({ outcome: "not-feasible" })),
      /reason is required for outcome "not-feasible"/,
    );
    for (const [repositories, pattern] of [
      [[], /repositories is required/],
      [["acme"], /repositories must be a non-empty list of owner\/repo names/],
      [[1], /repositories must be a list of strings/],
      ["acme/app", /repositories must be a list of strings/],
    ] as const) {
      invalid(
        () =>
          parseInvestigationResult({ outcome: "feasible", reason: "x", repositories }),
        pattern,
      );
    }
    invalid(
      () =>
        parseInvestigationResult({
          outcome: "already-covered",
          reason: "x",
          covering: "https://github.com/acme/app/pull/3",
        }),
      /covering must be an Issue URL or empty/,
    );
    invalid(
      () =>
        parseInvestigationResult({
          outcome: "already-covered",
          reason: "x",
          covering: 3,
        }),
      /covering must be a string/,
    );
    invalid(
      () =>
        parseInvestigationResult({ outcome: "not-feasible", reason: "x", covering: "u" }),
      /covering is not used by outcome "not-feasible"/,
    );
  });
});

const body = `Do it.\n\nProposal rules: none\n\nOrigin: ${requestUrl}`;
const fresh = (key: string, blockedBy: string[] = []) => ({
  key,
  repository: "acme/lib",
  title: `Title ${key}`,
  body,
  blockedBy,
});
const ready = (issues: unknown, extra: Record<string, unknown> = {}) => ({
  outcome: "PLAN_READY",
  deduplication: "verified",
  report: "## Plan",
  issues,
  ...extra,
});

describe("parsePlanResult", () => {
  it("reads a PLAN_READY plan with new and reused Issues", () => {
    const external = "https://github.com/other/repo/issues/2";
    const issues = [
      fresh("a"),
      fresh("b", ["a", external]),
      { key: "c", reuse: reuseUrl, blockedBy: ["b"] },
    ];
    assert.deepEqual(parsePlanResult(ready(issues), context), {
      outcome: "PLAN_READY",
      deduplication: "verified",
      report: "## Plan",
      issues,
      rootCause: null,
    });
    const unverified = parsePlanResult(
      ready([fresh("a")], { deduplication: "unverified" }),
      context,
    );
    assert.equal(unverified.outcome, "PLAN_READY");
    assert.equal(
      unverified.outcome === "PLAN_READY" && unverified.deduplication,
      "unverified",
    );
  });

  it("reads rootCause: empty as none, an Issue URL as written", () => {
    const url = "https://github.com/acme/app/issues/9";
    for (const [written, expected] of [["", null], [null, null], [url, url]]) {
      const value = ready([fresh("a")], { rootCause: written });
      const plan = parsePlanResult(value, context);
      assert.equal(plan.outcome === "PLAN_READY" && plan.rootCause, expected);
    }
  });

  it("rejects a rootCause that is not an Issue URL", () => {
    for (const rootCause of ["#9", "https://github.com/acme/app/pull/9"]) {
      invalid(
        () => parsePlanResult(ready([fresh("a")], { rootCause }), context),
        /rootCause must be an Issue URL or empty/,
      );
    }
  });

  it("reads PLAN_BLOCKED and AUTHORITY_UPDATE_REQUIRED", () => {
    for (const outcome of ["PLAN_BLOCKED", "AUTHORITY_UPDATE_REQUIRED"]) {
      // The schema makes every key present; unused ones are written empty.
      const unused = { deduplication: null, report: "", issues: [] };
      const value = { outcome, reason: "Gap", ...unused };
      assert.deepEqual(parsePlanResult(value, context), { outcome, reason: "Gap" });
    }
  });

  it("reads a reuse entry whose new-Issue fields are written empty", () => {
    const entry = { key: "c", reuse: reuseUrl, repository: "", title: " ", body: "" };
    const plan = parsePlanResult(ready([entry]), context);
    assert.deepEqual(plan.outcome === "PLAN_READY" && plan.issues, [
      { key: "c", reuse: reuseUrl, blockedBy: [] },
    ]);
  });

  const rejected: Array<[string, unknown, RegExp]> = [
    [
      "a bad deduplication",
      ready([fresh("a")], { deduplication: "maybe" }),
      /deduplication must be one of "verified", "unverified"/,
    ],
    [
      "a missing deduplication",
      ready([fresh("a")], { deduplication: null }),
      /deduplication is required/,
    ],
    ["a missing report", ready([fresh("a")], { report: "" }), /report is required/],
    ["an empty plan", ready([]), /issues is required/],
    ["a list that is not one", ready("a"), /issues must be a list of objects/],
    ["an entry that is no object", ready(["a"]), /issues must be a list of objects/],
    [
      "an entry with an unknown key",
      ready([{ ...fresh("a"), labels: ["x"] }]),
      /issues\[0\] has the unknown field "labels"/,
    ],
    ["a missing key", ready([{ ...fresh("a"), key: "" }]), /issues\[0\]: key must be/],
    ["a duplicated key", ready([fresh("a"), fresh("a")]), /key "a" is duplicated/],
    [
      "an uninventoried repository",
      ready([{ ...fresh("a"), repository: "acme/other" }]),
      /issue "a": the stage read no inventory of acme\/other/,
    ],
    ["an empty title", ready([{ ...fresh("a"), title: " " }]), /issue "a": title must/],
    ["an empty body", ready([{ ...fresh("a"), body: "" }]), /issue "a": body must/],
    [
      "a body without the origin line",
      ready([{ ...fresh("a"), body: "Origin: elsewhere" }]),
      /issue "a": the body lacks the line Origin:/,
    ],
    [
      "a reuse URL that is not the request's own",
      ready([{ key: "a", reuse: "https://github.com/acme/lib/issues/9", blockedBy: [] }]),
      /issue "a": reuse .* is not one of the request's own Issues/,
    ],
    [
      "a reuse listed twice",
      ready([
        { key: "a", reuse: reuseUrl, blockedBy: [] },
        { key: "b", reuse: reuseUrl, blockedBy: [] },
      ]),
      /is reused twice/,
    ],
    [
      "a blockedBy that is no list",
      ready([{ ...fresh("a"), blockedBy: "b" }]),
      /issues\[0\]\.blockedBy must be a list of strings/,
    ],
    [
      "a blockedBy of non-strings",
      ready([{ ...fresh("a"), blockedBy: [1] }]),
      /issues\[0\]\.blockedBy must be a list of strings/,
    ],
    [
      "an unknown edge",
      ready([fresh("a", ["z"])]),
      /issue "a": blockedBy z is neither a key nor an Issue URL/,
    ],
    ["a self-edge", ready([fresh("a", ["a"])]), /issue "a" is blocked by itself/],
    [
      "a reuse blocked by itself",
      ready([{ key: "a", reuse: reuseUrl, blockedBy: [reuseUrl] }]),
      /issue "a" is blocked by itself/,
    ],
    [
      "a cycle",
      ready([fresh("a", ["c"]), fresh("b", ["a"]), fresh("c", ["b"])]),
      /blockedBy has a cycle: a -> c -> b -> a/,
    ],
  ];
  for (const field of ["repository", "title", "body"]) {
    rejected.push([
      `a reuse entry with a ${field}`,
      ready([{ key: "a", reuse: reuseUrl, [field]: "x" }]),
      /^issue "a": a reuse entry takes no repository, title or body$/,
    ]);
  }
  for (const [name, value, pattern] of rejected) {
    it(`rejects ${name}`, () => {
      invalid(() => parsePlanResult(value, context), pattern);
    });
  }

  it("reads an absent blockedBy as no dependencies", () => {
    const bare = { key: "a", repository: "acme/lib", title: "Title a", body };
    const issues = [
      bare,
      { key: "b", reuse: reuseUrl, blockedBy: null },
      { ...fresh("d"), blockedBy: [] },
      fresh("c", ["a", "b"]),
    ];
    assert.deepEqual(parsePlanResult(ready(issues), context), {
      outcome: "PLAN_READY",
      deduplication: "verified",
      report: "## Plan",
      issues: [
        { ...bare, blockedBy: [] },
        { key: "b", reuse: reuseUrl, blockedBy: [] },
        fresh("d"),
        fresh("c", ["a", "b"]),
      ],
      rootCause: null,
    });
    invalid(
      () => parsePlanResult(ready([bare, fresh("c", ["z"])]), context),
      /issue "c": blockedBy z is neither a key nor an Issue URL/,
    );
  });

  it("accepts a diamond of edges", () => {
    const plan = parsePlanResult(
      ready([fresh("a"), fresh("b", ["a"]), fresh("c", ["a"]), fresh("d", ["b", "c"])]),
      context,
    );
    assert.equal(plan.outcome, "PLAN_READY");
  });
});
