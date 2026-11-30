import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { rejection } from "../github/fake-github.test.ts";
import { recordingGit } from "./fake-git.test.ts";
import { Git } from "./git.ts";
import type { HostAnswer } from "./host-socket.ts";
import {
  fixedToken,
  openJobToken,
  renewMargin,
  tokenSourceOf,
} from "./job-token.ts";

const bot = { login: "nibfin-app[bot]", id: 900 };
const start = Date.parse("2026-11-30T10:00:00Z");
const hour = 60 * 60 * 1000;

function minted(token: string, expiresAt: number): HostAnswer {
  return {
    status: 200,
    body: { token, expires_at: new Date(expiresAt).toISOString(), bot },
  };
}

/** A socket answering `answers` in turn, and a settable clock. */
function fakeSocket(answers: HostAnswer[]) {
  const calls: string[] = [];
  const clock = { now: start };
  return {
    calls,
    clock,
    deps: {
      post: (socket: string, path: string) => {
        calls.push(`${socket} ${path}`);
        const answer = answers.shift();
        return answer === undefined
          ? Promise.reject(new Error("no answer"))
          : Promise.resolve(answer);
      },
      now: () => clock.now,
    },
  };
}

describe("openJobToken", () => {
  it("asks once, then renews only within the margin", async () => {
    const socket = fakeSocket([
      minted("ghs_one", start + hour),
      minted("ghs_two", start + 2 * hour),
    ]);
    const job = await openJobToken("/s.sock", "ghs_env", socket.deps);
    assert.deepEqual(job.bot, { id: 900, login: "nibfin-app[bot]" });
    assert.equal(await job.tokens.current(), "ghs_one");
    socket.clock.now = start + hour - renewMargin - 1;
    assert.equal(await job.tokens.current(), "ghs_one");
    assert.deepEqual(socket.calls, ["/s.sock /token"]);
    socket.clock.now = start + hour - renewMargin + 1;
    const [a, b] = await Promise.all([job.tokens.current(), job.tokens.current()]);
    assert.deepEqual([a, b], ["ghs_two", "ghs_two"]);
    assert.equal(await job.tokens.current(), "ghs_two");
    assert.deepEqual(socket.calls, ["/s.sock /token", "/s.sock /token"]);
    assert.equal(
      job.tokens.redact("ghs_env ghs_one ghs_two other"),
      "*** *** *** other",
    );
  });

  it("keeps the host's code when the socket refuses", async () => {
    const socket = fakeSocket([
      { status: 502, body: { code: "HOST_WORKER_UNREACHABLE", message: "down" } },
    ]);
    const error = await rejection(openJobToken("/s.sock", "ghs_env", socket.deps));
    assert.equal((error as { code: string }).code, "HOST_WORKER_UNREACHABLE");
  });

  it("refuses a malformed token answer", async () => {
    const good = minted("ghs_one", start + hour).body as Record<string, unknown>;
    const bodies: unknown[] = [
      null,
      "text",
      { ...good, token: "" },
      { ...good, token: "has space" },
      { ...good, token: 5 },
      { ...good, expires_at: "never" },
      { ...good, expires_at: 5 },
      { ...good, bot: null },
      { ...good, bot: { login: "taco", id: 1 } },
      { ...good, bot: { login: 5, id: 1 } },
      { ...good, bot: { login: "a[bot]", id: "1" } },
      { ...good, bot: { login: "a[bot]", id: 1.5 } },
      { ...good, bot: { login: "a[bot]", id: 0 } },
    ];
    for (const body of bodies) {
      const socket = fakeSocket([{ status: 200, body }]);
      const error = await rejection(openJobToken("/s.sock", "ghs_env", socket.deps));
      assert.equal((error as { code: string }).code, "HOST_SOCKET_ANSWER_INVALID");
      assert.equal(
        (error as Error).message,
        "The job socket's POST /token answer is not " +
          "{token, expires_at, bot: {login, id}}",
      );
    }
  });

  it("fails the renewal with its code, and renews again on the next call", async () => {
    const socket = fakeSocket([
      minted("ghs_one", start + 1000),
      { status: 403, body: { code: "JOB_NOT_YOURS" } },
      minted("ghs_two", start + hour),
    ]);
    const job = await openJobToken("/s.sock", "ghs_env", socket.deps);
    const error = await rejection(job.tokens.current());
    assert.equal((error as { code: string }).code, "JOB_NOT_YOURS");
    assert.equal(await job.tokens.current(), "ghs_two");
  });

  it("uses the real socket and clock by default", async () => {
    const error = await rejection(openJobToken("/nonexistent/host.sock", "ghs_env"));
    assert.equal((error as { code: string }).code, "HOST_SOCKET_UNREACHABLE");
  });
});

describe("fixedToken and tokenSourceOf", () => {
  it("is the fixed token, masked", async () => {
    const source = fixedToken("ghs_fixed");
    assert.equal(await source.current(), "ghs_fixed");
    assert.equal(source.redact("a ghs_fixed b"), "a *** b");
  });

  it("prefers the context's source", async () => {
    const tokens = fixedToken("ghs_renewed");
    assert.equal(tokenSourceOf({ token: "ghs_env", tokens }), tokens);
    assert.equal(await tokenSourceOf({ token: "ghs_env" }).current(), "ghs_env");
  });
});

describe("Git with a token source", () => {
  it("reads the current token for each remote command, masking each", async () => {
    let current = "ghs_one";
    const source = {
      current: () => Promise.resolve(current),
      redact: (text: string) =>
        text.replaceAll("ghs_one", "***").replaceAll("ghs_two", "***"),
    };
    const recorder = recordingGit(() => ({
      exitCode: 0,
      stdout: "ghs_one ghs_two",
      stderr: "",
    }));
    const git = new Git({
      workspace: resolve("/w"),
      coreRepo: resolve("/core"),
      remoteUrl: "https://github.com/acme/app.git",
      token: source,
      run: recorder.run,
    });
    const header = (index: number) => recorder.calls[index].env.GIT_CONFIG_VALUE_0;
    assert.equal((await git.remote(["fetch"])).stdout, "*** ***");
    current = "ghs_two";
    await git.remote(["fetch"]);
    const basic = (token: string) =>
      `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    assert.equal(header(0), basic("ghs_one"));
    assert.equal(header(1), basic("ghs_two"));
  });
});
