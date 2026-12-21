// Host commands (Proposal R14.15): who a command is relayed to, its record and result,
// how a revoke ends it, and the MCP tools that call these routes.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { commandOf, commandResultOf, runnerOf } from "./command.ts";
import type { Config, WorkerEnv } from "./config.ts";
import {
  call,
  checkIn,
  connect,
  userToken,
  type Worker,
} from "./drive-worker.test.ts";
import "./fake-cloudflare.test.ts";
import {
  FakeResponsePair,
  type FakeSocket,
  fakeWorker,
  installationId,
  request,
} from "./fake-worker.test.ts";
import { failure } from "./http.ts";
import { commandPrefix, commandTimeKey } from "./keys.ts";
import { ObjectQuota } from "./mcp-ask.ts";
import { hostTools } from "./mcp-host-tools.ts";
import { badArgument } from "./mcp-tools.ts";
import { route } from "./routes.ts";

(globalThis as { WebSocketRequestResponsePair?: unknown })
  .WebSocketRequestResponsePair = FakeResponsePair;

let logs: string[] = [];
let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logs = [];
  logMock = mock.method(console, "log", (line: string) => {
    logs.push(line);
  });
});
afterEach(() => logMock.mock.restore());

const day = 24 * 60 * 60 * 1000;
const runner = { version: "1.2.3" };
const unknownId = "00000000-0000-4000-8000-000000000009";

const ann = { status: 200, body: { id: 100, login: "ann" } };
const worker = () => fakeWorker({ routes: { "GET /user": ann } });

/** A registered host of the user with a connected socket that declared a runner. */
async function runnerHost(
  w: Worker,
  providers = ["claude", "codex"],
  name = "laptop",
) {
  const key = await checkIn(w, name);
  const socket = await connect(w, key, {}, {
    runner,
    station: { jobs: 2, providers },
  });
  return { key, socket };
}

const issue = (
  w: Worker,
  command: string,
  value: unknown,
  mode = "plan",
  host = "laptop",
  user = 100,
) =>
  call(w, `/hosts/${user}/${host}/commands`, {
    method: "POST",
    token: userToken,
    json: { command, value, mode },
  });

const read = (w: Worker, id: unknown) =>
  call(w, `/commands/${id as string}`, { token: userToken });

const post = (w: Worker, key: string, id: unknown, result: unknown) =>
  call(w, `/hosts/commands/${id as string}/done`, {
    method: "POST",
    token: key,
    json: { result },
  });

const commandsSent = (socket: FakeSocket) =>
  socket.messages().filter(({ type }) => type === "command");

const stored = async (w: Worker) =>
  [...(await w.storage.list({ prefix: commandPrefix })).values()];

describe("command rules", () => {
  it("takes only the four commands with their values", () => {
    for (const [command, value] of [
      ["upgrade", null], ["jobs", 1], ["jobs", 64], ["jobs", "auto"],
      ["remove_provider", "codex"], ["serve_installation", 7],
    ]) {
      assert.ok(commandOf(command, value, "apply"), `${command} ${value}`);
    }
    for (const [command, value, mode] of [
      ["upgrade", 1, "plan"], ["jobs", 0, "plan"], ["jobs", 65, "plan"],
      ["jobs", 1.5, "plan"], ["remove_provider", "Bad;rm", "plan"],
      ["remove_provider", 1, "plan"], ["serve_installation", "7", "plan"],
      ["pause", null, "plan"], ["upgrade", null, "run"],
    ]) {
      assert.equal(commandOf(command, value, mode), undefined, `${command} ${value}`);
    }
  });

  it("takes a runner version and a small result", () => {
    assert.equal(runnerOf(undefined), null);
    assert.deepEqual(runnerOf({ version: "v1", extra: 1 }), { version: "v1" });
    assert.deepEqual(runnerOf({ version: "v1", starts: true }),
      { version: "v1", starts: true });
    for (const starts of [false, 1, "true", null]) {
      assert.deepEqual(runnerOf({ version: "v1", starts }), { version: "v1" });
    }
    for (const value of [null, {}, { version: "" }, { version: 1 }]) {
      assert.equal(runnerOf(value), undefined);
    }
    assert.ok(commandResultOf({ state: "done" }));
    for (const value of [
      null, [], "done", {}, { state: 1 }, { state: "done", output: "x".repeat(65536) },
    ]) {
      assert.equal(commandResultOf(value), undefined);
    }
  });
});

describe("hello with a runner", () => {
  it("keeps it until a later hello omits it, and refuses a wrong one", async () => {
    const w = worker();
    const { socket } = await runnerHost(w);
    const attachment = () => socket.deserializeAttachment() as { runner?: object };
    assert.deepEqual(attachment().runner, runner);
    await w.service.message(socket, JSON.stringify({ type: "hello", slots: {} }));
    assert.equal(attachment().runner, undefined);
    await w.service.message(
      socket, JSON.stringify({ type: "hello", slots: {}, runner: { version: 3 } }));
    assert.equal(socket.closed?.code, 1008);
  });
});

describe("a command for the user's own host", () => {
  it("is recorded, sent, and read back with the host's result", async () => {
    const w = worker();
    const { key, socket } = await runnerHost(w);
    const sent = await issue(w, "jobs", 4);
    assert.equal(sent.status, 201);
    const { id } = sent.body;
    assert.deepEqual(sent.body, {
      id, state: "pending", host: "laptop", command: "jobs", value: 4, mode: "plan",
      created_at: new Date(w.deps.clock.now).toISOString(),
    });
    assert.deepEqual(commandsSent(socket),
      [{ type: "command", id, command: "jobs", value: 4, mode: "plan" }]);
    assert.equal((await read(w, id)).body.state, "pending");

    const result = { state: "done", output: { jobs: 4 } };
    assert.deepEqual((await post(w, key, id, result)).body, { state: "done" });
    const again = await post(w, key, id, { state: "failed" });
    assert.deepEqual(again.body, { state: "done" });
    const { body } = await read(w, id);
    assert.equal(body.state, "finished");
    assert.equal(body.outcome, "failed");
    assert.deepEqual(body.result, result);
    assert.equal(body.done_at, new Date(w.deps.clock.now).toISOString());
    assert.ok(!JSON.stringify([await stored(w), logs]).includes(userToken));
    assert.ok(!JSON.stringify(await stored(w)).includes(key));
  });

  it("is only logged as unsent when the socket fails", async () => {
    const w = worker();
    const { socket } = await runnerHost(w);
    socket.failSend = true;
    assert.equal((await issue(w, "upgrade", null)).status, 201);
    assert.ok(logs.some((line) => line.includes("COMMAND_SEND_FAILED")));
    assert.equal((await stored(w)).length, 1);
  });

  it("refuses a wrong value, or a provider the host does not have", async () => {
    const w = worker();
    await runnerHost(w, ["claude"]);
    for (const [command, value] of [["jobs", 99], ["remove_provider", "codex"]]) {
      const answer = await issue(w, command as string, value);
      assert.equal(answer.body.code, "COMMAND_INVALID");
    }
    assert.deepEqual(await stored(w), []);
  });

  it("removes no provider from a host that declares none", async () => {
    const w = worker();
    await connect(w, await checkIn(w), {}, { runner });
    const answer = await issue(w, "remove_provider", "claude");
    assert.equal(answer.body.code, "COMMAND_INVALID");
  });

  it("answers the terminal command for any host it cannot command", async () => {
    const w = worker();
    const { key, socket } = await runnerHost(w);
    await checkIn(w, "offline");
    await connect(w, await checkIn(w, "bare"));
    const code = (await call(w, "/hosts/codes", { method: "POST", token: userToken }))
      .body.code;
    const hosted = (await call(w, "/hosts", {
      method: "POST", json: { name: "hosted", code },
    })).body.key as string;
    const theirs = await connect(w, hosted, {}, { runner });
    for (const [host, user] of [
      ["laptop", 2], ["missing", 100], ["offline", 100], ["bare", 100], ["hosted", 100],
    ] as const) {
      const answer = await issue(w, "upgrade", null, "apply", host, user);
      assert.equal(answer.status, 200, host);
      assert.equal(answer.body.state, "run_on_host", host);
      assert.equal(
        answer.body.command, "gh extension upgrade nibfin && gh nibfin upgrade");
    }
    for (const [command, value, text] of [
      ["jobs", "auto", "gh nibfin station add <provider> --jobs auto"],
      ["remove_provider", "codex", "gh nibfin station remove codex"],
      ["serve_installation", 7,
        "run `gh nibfin init` in a repository of installation 7 on that host"],
    ] as const) {
      const answer = await issue(w, command, value, "plan", "offline");
      assert.equal(answer.body.command, text);
    }
    assert.deepEqual(await stored(w), []);
    assert.deepEqual([...commandsSent(socket), ...commandsSent(theirs)], []);
    const refused = await post(w, hosted, unknownId, { state: "done" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "HOST_NOT_ALLOWED");
    const foreign = await post(w, key, unknownId, { state: "done" });
    assert.equal(foreign.body.code, "COMMAND_NOT_FOUND");
  });

  it("takes a result only from its host, and only a small one", async () => {
    const w = worker();
    await runnerHost(w);
    const other = await checkIn(w, "other");
    const { id } = (await issue(w, "upgrade", null)).body;
    assert.equal((await post(w, other, id, { state: "done" })).status, 404);
    for (const result of [
      "done", { state: "done", output: "x".repeat(70_000) },
      { state: "done", output: "x".repeat(200_000) },
    ]) {
      const answer = await post(w, other, id, result);
      assert.equal(answer.body.code, "COMMAND_RESULT_INVALID");
    }
  });

  it("is shown to its issuer only, for 24 hours", async () => {
    const w = worker();
    await runnerHost(w);
    const { id } = (await issue(w, "upgrade", null)).body;
    const record = (await stored(w))[0] as { createdAt: number };
    await w.storage.put(`cmd:${unknownId}`, { ...record, userId: 2 });
    // Another user's command, entered by when it was issued like every record.
    await w.storage.put(commandTimeKey(record.createdAt, unknownId), "100:laptop");
    assert.equal((await read(w, unknownId)).body.code, "COMMAND_NOT_FOUND");
    w.deps.clock.now += day - 1;
    assert.equal((await read(w, id)).status, 200);
    w.deps.clock.now += 1;
    assert.equal((await read(w, id)).body.code, "COMMAND_NOT_FOUND");
    assert.deepEqual(await stored(w), []);
  });

  it("is deleted with the installation", async () => {
    const w = worker();
    await runnerHost(w);
    await issue(w, "upgrade", null);
    await call(w, "/webhook", {
      method: "POST",
      headers: { "x-github-event": "installation" },
      body: JSON.stringify({ action: "deleted" }),
    });
    assert.deepEqual(await stored(w), []);
  });
});

describe("a revoke and pending commands", () => {
  const states = async (w: Worker, ids: unknown[]) => {
    const found = [];
    for (const id of ids) {
      const { body } = await read(w, id);
      found.push([body.state, body.outcome, body.result]);
    }
    return found;
  };
  const failed = ["finished", "failed", { state: "failed", code: "HOST_REVOKED" }];
  const waiting = ["pending", undefined, undefined];

  async function pending(w: Worker) {
    const { key } = await runnerHost(w, ["claude"]);
    await runnerHost(w, ["claude"], "other");
    const ids = [
      (await issue(w, "remove_provider", "claude", "apply")).body.id,
      (await issue(w, "remove_provider", "claude", "plan")).body.id,
      (await issue(w, "upgrade", null, "apply")).body.id,
      (await issue(w, "upgrade", null, "apply", "other")).body.id,
    ];
    return { key, ids };
  }

  it("reads the host's own revoke as the last provider removed", async () => {
    const w = worker();
    const { key, ids } = await pending(w);
    await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.deepEqual(await states(w, ids), [
      ["finished", "host_removed", { state: "host_revoked" }], failed, failed, waiting,
    ]);
  });

  it("never reports a removal done when a user revoked the host", async () => {
    const w = worker();
    const { ids } = await pending(w);
    await call(w, "/hosts/100/laptop", { method: "DELETE", token: userToken });
    assert.deepEqual(await states(w, ids), [failed, failed, failed, waiting]);
  });

  it("does not take one of several providers' removal as done", async () => {
    const w = worker();
    const { key } = await runnerHost(w);
    const { id } = (await issue(w, "remove_provider", "codex", "apply")).body;
    await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.deepEqual(await states(w, [id]), [failed]);
  });
});

describe("how a finished command ended", () => {
  const values = {
    upgrade: null, jobs: 2, remove_provider: "codex", serve_installation: 9,
  } as const;
  type Name = keyof typeof values;

  /** The read of a command of `command` and `mode` after the host posted `result`. */
  async function ended(command: Name, mode: string, result: object) {
    const w = worker();
    const { key } = await runnerHost(w);
    const { id } = (await issue(w, command, values[command], mode)).body;
    await post(w, key, id, result);
    const { body } = await read(w, id);
    assert.deepEqual((await read(w, id)).body, body);
    assert.equal(body.state, "finished");
    assert.deepEqual(((await stored(w))[0] as { result: object }).result, result);
    return body as {
      outcome: string;
      result: Record<string, unknown>;
      preview?: { plan?: object; next: string };
    };
  }

  const plan = {
    steps: [{ name: "jobs", current: "1", next: "2", noChange: false }],
    notes: ["a note"],
  };
  const refusal = {
    code: "confirmation_required",
    message: "gh nibfin needs confirmation; rerun with --yes",
    plan,
  };
  const readOnly = { plan, result: { items: [] } };

  it("takes the runner's word for it, and calls an unknown one failed", async () => {
    for (const [state, mode, outcome] of [
      ["done", "apply", "succeeded"],
      ["done", "plan", "failed"],
      ["refused", "plan", "refused"],
      ["failed", "apply", "failed"],
      ["auth_needed", "apply", "auth_needed"],
      ["login_needed", "plan", "login_needed"],
      ["host_revoked", "apply", "host_removed"],
      ["finished", "apply", "failed"],
      ["succeeded", "apply", "failed"],
    ] as const) {
      const result = { state, code: "some_code", command: "gh nibfin login" };
      const body = await ended("remove_provider", mode, result);
      assert.equal(body.outcome, outcome, `${state} ${mode}`);
      assert.deepEqual(body.result, result);
      assert.equal(body.preview, undefined);
    }
  });

  it("shows a plan to confirm without the CLI's refusal", async () => {
    for (const [command, apply] of [
      ["remove_provider", "mode apply."],
      ["serve_installation", "mode apply."],
      ["jobs", "no mode; it then runs at once."],
      ["upgrade", "no mode; it then runs at once."],
    ] as const) {
      const nested = command === "upgrade";
      const output = nested ? { extension: "updated", upgrade: refusal } : refusal;
      const result = { state: "done", message: "planned", output };
      const body = await ended(command, "plan", result);
      assert.equal(body.outcome, "preview_ready", command);
      assert.deepEqual(body.preview?.plan, plan);
      const next = String(body.preview?.next);
      assert.ok(next.startsWith("This is a preview; nothing has changed yet."), command);
      const call = "After they confirm, call the same tool again with the same values";
      assert.ok(next.endsWith(`${call} and ${apply}`), command);
      assert.deepEqual(body.result, {
        state: "done",
        message: "planned",
        output: nested ? { extension: "updated", upgrade: { plan } } : { plan },
      });
      assert.ok(!JSON.stringify(body).includes("--yes"), command);
    }
  });

  it("asks for no confirmation when there is nothing to apply", async () => {
    for (const [command, result, shown] of [
      ["remove_provider", { state: "done", output: readOnly }, plan],
      ["serve_installation", { state: "done", output: readOnly }, plan],
      ["upgrade", { state: "done", output: { upgrade: readOnly } }, plan],
      ["jobs", { state: "done", output: readOnly }, plan],
      ["remove_provider", { state: "done", code: "no_stations" }, undefined],
    ] as const) {
      const body = await ended(command, "plan", result);
      assert.equal(body.outcome, "preview_ready", command);
      assert.deepEqual(body.preview?.plan, shown);
      assert.ok(body.preview?.next.includes("there is nothing to confirm"));
      const takesMode = command === "remove_provider" ||
        command === "serve_installation";
      assert.ok(body.preview?.next.includes(takesMode ? "mode apply" : "no mode"));
      assert.deepEqual(body.result, result);
    }
  });

  it("finds no preview in any other output", async () => {
    for (const [command, output] of [
      // Left out by the host for being too large.
      ["remove_provider", undefined],
      ["remove_provider", null],
      ["remove_provider", JSON.stringify(refusal)],
      ["remove_provider", [refusal]],
      ["remove_provider", { plan }],
      ["remove_provider", { code: "confirmation_required" }],
      ["remove_provider", { code: "confirmation_required", plan: "text" }],
      ["remove_provider", { upgrade: refusal }],
      ["upgrade", refusal],
      ["upgrade", null],
      ["upgrade", { upgrade: null }],
    ] as const) {
      const result = { state: "done", message: "no plan here", output };
      const sent = JSON.parse(JSON.stringify(result)) as object;
      const body = await ended(command, "plan", sent);
      assert.equal(body.outcome, "failed", JSON.stringify(output));
      assert.equal(body.preview, undefined);
      assert.deepEqual(body.result, sent);
    }
  });

  it("keeps a refusal with a plan a refusal", async () => {
    const result = { state: "refused", code: "installation_not_served", output: refusal };
    const body = await ended("serve_installation", "plan", result);
    assert.equal(body.outcome, "refused");
    assert.equal(body.preview, undefined);
    assert.deepEqual(body.result, result);
  });
});

describe("the host command tools", () => {
  const tool = (name: string) => hostTools.find((one) => one.definition.name === name)!;

  function run(
    w: Worker,
    name: string,
    args: Record<string, unknown>,
    refuse?: Response,
  ) {
    const env = {
      QUEUE: {
        idFromName: (id: string) => id,
        get: (id: unknown) => ({
          fetch: async (sent: Request) => {
            assert.equal(id, `installation:${installationId}`);
            if (refuse !== undefined) {
              return refuse;
            }
            try {
              return await route(w.service, sent);
            } catch (error) {
              return failure(error);
            }
          },
        }),
      },
    } as unknown as WorkerEnv;
    const context = {
      deps: w.deps,
      env,
      app: {} as Config,
      origin: "https://worker.example",
      count: { used: 0 },
      userId: 100,
    };
    const found = tool(name).run(context, userToken, args);
    return found as Promise<{ structuredContent: Record<string, unknown> }>;
  }

  const on = { installation: installationId, host: "laptop" };
  const planned = { ...on, mode: "plan" };

  it("sends each command to the user's host and reads it back", async () => {
    const w = worker();
    const { socket } = await runnerHost(w);
    let id: unknown;
    for (const [name, args] of [
      ["host_upgrade", on],
      ["host_jobs", { ...on, jobs: "auto" }],
      ["host_remove_provider", { ...planned, provider: "codex" }],
      ["host_remove_provider", { ...on, mode: "apply", provider: "codex" }],
      ["host_serve_installation", { ...on, mode: "apply", target_installation: 9 }],
      ["host_serve_installation", { ...planned, target_installation: 9 }],
    ] as const) {
      const answer = await run(w, name, args);
      assert.equal(answer.structuredContent.state, "pending", name);
      id = answer.structuredContent.id;
    }
    assert.deepEqual(commandsSent(socket).map((m) => [m.command, m.value, m.mode]), [
      ["upgrade", null, "apply"], ["jobs", "auto", "apply"],
      ["remove_provider", "codex", "plan"], ["remove_provider", "codex", "apply"],
      ["serve_installation", 9, "apply"], ["serve_installation", 9, "plan"],
    ]);
    const found = await run(w, "host_command", { installation: installationId, id });
    assert.equal(found.structuredContent.command, "serve_installation");
  });

  it("reads a preview back as one", async () => {
    const w = worker();
    const { key } = await runnerHost(w);
    const args = { ...planned, provider: "codex" };
    const { id } = (await run(w, "host_remove_provider", args)).structuredContent;
    const output = { code: "confirmation_required", plan: { steps: [] } };
    await post(w, key, id, { state: "done", output });
    const found = await run(w, "host_command", { installation: installationId, id });
    const { state, outcome, preview } = found.structuredContent;
    assert.deepEqual([state, outcome], ["finished", "preview_ready"]);
    assert.deepEqual((preview as { plan: object }).plan, { steps: [] });
  });

  it("refuses wrong arguments with their codes", async () => {
    const w = worker();
    for (const [name, args, code] of [
      ["host_upgrade", { ...on, host: "../x" }, "HOST_NAME_INVALID"],
      ["host_jobs", { ...on, jobs: 65 }, "COMMAND_INVALID"],
      ["host_command", { installation: installationId, id: ".." }, "COMMAND_NOT_FOUND"],
      ["host_command", { installation: installationId, id: unknownId },
        "COMMAND_NOT_FOUND"],
    ] as const) {
      await assert.rejects(async () => run(w, name, args), { code });
    }
  });

  it("checks arguments' types and leaves their values to the object", () => {
    const bad = (name: string, args: object) =>
      badArgument(tool(name).definition.inputSchema, args);
    assert.equal(bad("host_upgrade", on), undefined);
    for (const mode of ["plan", "apply"]) {
      assert.equal(bad("host_upgrade", { ...on, mode }), "mode");
      assert.equal(bad("host_jobs", { ...on, jobs: 2, mode }), "mode");
    }
    for (const [name, value] of [
      ["host_remove_provider", { provider: "codex" }],
      ["host_serve_installation", { target_installation: 9 }],
    ] as const) {
      assert.equal(bad(name, { ...on, ...value }), "mode");
      assert.equal(bad(name, { ...planned, ...value }), undefined);
      assert.equal(bad(name, { ...on, ...value, mode: "run" }), undefined);
    }
    assert.equal(bad("host_upgrade", { ...on, installation: "42" }), "installation");
    assert.equal(bad("host_upgrade", { ...on, installation: 1.5 }), "installation");
    assert.equal(bad("host_upgrade", { ...on, installation: 0 }), "installation");
    assert.equal(bad("host_jobs", { ...on, jobs: "auto" }), undefined);
    assert.equal(bad("host_jobs", { ...on, jobs: 65 }), undefined);
    assert.equal(bad("host_jobs", on), "jobs");
  });

  it("passes a used up quota on as one", async () => {
    const body = { code: "CLOUDFLARE_QUOTA_EXCEEDED", message: "used up" };
    const refuse = Response.json(body, { status: 503 });
    await assert.rejects(run(worker(), "host_upgrade", on, refuse), ObjectQuota);
  });

  it("reads a command only with a token that reaches the installation", async () => {
    const w = worker();
    const answer = await route(w.service, request(
      `/installations/${installationId}/commands/${unknownId}`)).catch(failure);
    assert.equal(answer.status, 401);
  });
});
