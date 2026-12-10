// Shared test support for nibfin-host: fixed values, a fake fetch and timers the test
// moves. It holds no tests of its own.
import assert from "node:assert/strict";
import type { PodmanRequest } from "./pull-image.ts";
import type { After } from "./link.ts";

export const jobId = "0f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b";
export const otherJobId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

export const digestImage = `ghcr.io/taco3064/nibfin@sha256:${"b".repeat(64)}`;

export const settingsJson = {
  worker: "https://nibfin.example.workers.dev",
  installation: 123,
  user: 42,
  name: "desk",
  image: digestImage,
  providers: {
    codex: { slots: 1 },
    claude: { slots: 2, model: "claude-opus-5-5" },
    scripted: { slots: 0 },
  },
};

export const tokenAnswer = {
  token: "ghs_secret",
  expires_at: "2026-11-30T13:00:00Z",
  bot: { login: "nibfin-octo[bot]", id: 99 },
};

/** An answer, or what fetch rejects with (an error or any other value). */
export type Reply = Response | Error | string;

/** A fake fetch that plays `replies` in order and records each request. */
export function fakeFetch(...replies: Reply[]) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const fetch = async (input: string, init: RequestInit) => {
    requests.push({ url: input, init });
    await Promise.resolve();
    const reply = replies.shift();
    assert.ok(reply !== undefined, "fetch ran more often than the test expects");
    if (reply instanceof Response) {
      return reply;
    }
    // A rejection with any value, not only an Error, as fetch may give.
    throw reply as Error;
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests, replies };
}

/** Timers that run only when the test moves the clock. */
export function manualTimers() {
  let now = 0;
  let timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const after: After = (ms, fn) => {
    const timer = { at: now + ms, fn, live: true };
    timers.push(timer);
    return () => {
      timer.live = false;
    };
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      timers = timers.filter((t) => t.live);
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) {
        break;
      }
      now = next.at;
      next.live = false;
      next.fn();
    }
    now = end;
  };
  return { after, advance, pending: () => timers.filter((t) => t.live).length };
}

/** One podman call's answer: its output and exit code, chosen by its arguments. */
export interface PodmanReply {
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
}

/** A fake podman: `answer` picks each call's reply; every call is recorded. */
export function fakePodman(answer: (args: readonly string[]) => PodmanReply) {
  const calls: PodmanRequest[] = [];
  const run = async (request: PodmanRequest) => {
    calls.push(request);
    await Promise.resolve();
    const reply = answer(request.args);
    request.stdout.write(reply.stdout ?? "");
    request.stderr.write(reply.stderr ?? "");
    return { exitCode: reply.exitCode, signal: null };
  };
  return { run, calls };
}
