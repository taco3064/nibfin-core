import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import { WebSocketServer } from "ws";
import { aliveMessage } from "../worker/alive.ts";
import { jobId, manualTimers } from "./fixtures.test.ts";
import {
  type Connection,
  type ConnectionEvents,
  dialWebSocket,
  helloMessage,
  type LinkState,
  realAfter,
  WorkerLink,
} from "./link.ts";
import type { HostJob, InvalidJob } from "./job.ts";

interface FakeConnection extends Connection {
  url: string;
  key: string;
  events: ConnectionEvents;
  sent: string[];
  pings: number;
  terminated: boolean;
}

function harness() {
  const timers = manualTimers();
  const connections: FakeConnection[] = [];
  const lines: string[] = [];
  const states: LinkState[] = [];
  const jobs: HostJob[] = [];
  const invalid: InvalidJob[] = [];
  const stops: string[] = [];
  const waiting: object[] = [];
  const stations: boolean[] = [];
  let events = 0;
  const link = new WorkerLink({
    base: "https://w.example",
    key: "k1",
    verificationSlots: 1,
    jobs: 2,
    providers: ["scripted", "claude"],
    dial: (url, key, connectionEvents) => {
      const connection: FakeConnection = {
        url, key, events: connectionEvents, sent: [], pings: 0, terminated: false,
        send(text) {
          this.sent.push(text);
        },
        ping() {
          this.pings += 1;
        },
        terminate() {
          this.terminated = true;
        },
      };
      connections.push(connection);
      return connection;
    },
    after: timers.after,
    log: (line) => lines.push(line),
    onState: (state) => states.push(state),
    onJob: (job) => jobs.push(job),
    onInvalidJob: (error) => invalid.push(error),
    onStop: (id) => stops.push(id),
    onWaiting: (said) => waiting.push(said),
    onStation: (said) => stations.push(said),
    onHostEvent: () => {
      events += 1;
    },
  });
  const last = () => connections[connections.length - 1];
  return {
    link, timers, connections, lines, states, jobs, invalid, stops, waiting, stations,
    last, events: () => events,
  };
}

const job = {
  type: "job", id: jobId, repo: "o/r", issue: 1, stage: "route",
  writers: [], unconditional: true,
};

describe("WorkerLink", () => {
  it("sends hello with the providers that have slots, in order", () => {
    const h = harness();
    h.link.start();
    assert.equal(h.last().url, "wss://w.example/hosts/connect");
    assert.equal(h.last().key, "k1");
    assert.equal(h.link.state, "connecting");
    h.last().events.open();
    assert.deepEqual(h.last().sent, [
      '{"type":"hello","station":{"jobs":2,"providers":["scripted","claude"]},' +
        '"slots":{"scripted":2,"claude":0},"verification":1,"alive":true,"waiting":true}',
    ]);
    assert.equal(h.link.state, "connected");
    assert.deepEqual(h.states, ["connecting", "connected"]);
    assert.equal(h.events(), 1);
  });

  it("pings every 25 s and drops a socket silent for 75 s", () => {
    const h = harness();
    h.link.start();
    h.last().events.open();
    h.timers.advance(25_000);
    assert.equal(h.last().pings, 1);
    h.last().events.pong();
    h.timers.advance(50_000);
    assert.equal(h.last().pings, 3);
    assert.equal(h.last().terminated, false);
    h.timers.advance(25_000);
    assert.equal(h.last().terminated, true);
    assert.match(h.lines.join("\n"), /No answer from the Worker for 75 s/);
  });

  it("sends no sign of life to a Worker that does not offer to take it", () => {
    const h = harness();
    h.link.start();
    h.last().events.open();
    for (let i = 0; i < 4; i += 1) {
      h.timers.advance(25_000);
      h.last().events.pong();
    }
    assert.equal(h.last().pings, 4);
    assert.equal(h.last().sent.length, 1);
  });

  it("sends a sign of life at the offer and with every ping, never for an answer", () => {
    const h = harness();
    const signs = () => h.last().sent.slice(1);
    h.link.start();
    h.last().events.open();
    h.last().events.message(aliveMessage);
    assert.deepEqual(signs(), [aliveMessage]);
    h.last().events.message(aliveMessage);
    assert.deepEqual(signs(), [aliveMessage]);
    for (let i = 2; i < 6; i += 1) {
      h.timers.advance(25_000);
      h.last().events.message(aliveMessage);
      assert.deepEqual(signs(), Array(i).fill(aliveMessage));
    }
    // The answers alone kept the link past its 75 s silence limit.
    assert.equal(h.last().terminated, false);
    assert.equal(h.events(), 1);
    assert.ok(!h.lines.some((line) => /not a job/.test(line)));
  });

  it("dials again after the Worker dropped it as silent, and waits for a new offer",
    () => {
      const h = harness();
      h.link.start();
      h.last().events.open();
      h.last().events.message(aliveMessage);
      h.last().events.close(4002, undefined, undefined);
      assert.equal(h.link.state, "connecting");
      h.timers.advance(1000);
      assert.equal(h.connections.length, 2);
      h.last().events.open();
      h.timers.advance(25_000);
      assert.equal(h.last().pings, 1);
      assert.equal(h.last().sent.length, 1);
      h.last().events.message(aliveMessage);
      assert.deepEqual(h.last().sent.slice(1), [aliveMessage]);
    });

  it("reconnects with a doubling backoff up to 60 s, reset after an open", () => {
    const h = harness();
    h.link.start();
    const delays: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const count = h.connections.length;
      h.last().events.close(1006, undefined, i === 0 ? "ECONNRESET" : undefined);
      let waited = 0;
      while (h.connections.length === count) {
        h.timers.advance(1000);
        waited += 1000;
      }
      delays.push(waited);
    }
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    assert.match(h.lines[0], /closed \(close 1006, ECONNRESET\); reconnecting in 1 s/);
    h.last().events.open();
    h.last().events.close(1011, 502, undefined);
    assert.match(h.lines.at(-1)!, /close 1011, HTTP 502\); reconnecting in 1 s/);
  });

  it("stops dialling when the key is refused, by close code or by 401", () => {
    for (const [code, status] of [[4001, undefined], [1006, 401]] as const) {
      const h = harness();
      h.link.start();
      h.last().events.open();
      h.last().events.close(code, status, undefined);
      assert.equal(h.link.state, "key-refused");
      h.timers.advance(120_000);
      assert.equal(h.connections.length, 1);
      assert.match(h.lines.join("\n"), /HOST_KEY_INVALID/);
      h.link.refuse();
      assert.equal(h.states.filter((s) => s === "key-refused").length, 1);
    }
  });

  it("hands over jobs, invalid jobs and ignores anything else", () => {
    const h = harness();
    h.link.start();
    h.last().events.open();
    h.last().events.message(JSON.stringify(job));
    h.last().events.message(JSON.stringify({ ...job, stage: "deploy" }));
    h.last().events.message("not json");
    h.last().events.message(JSON.stringify({ type: "hello" }));
    h.last().events.message("null");
    assert.equal(h.jobs.length, 1);
    assert.equal(h.jobs[0].id, jobId);
    assert.equal(h.invalid.length, 1);
    assert.equal(h.invalid[0].id, jobId);
    assert.equal(h.events(), 3);
    assert.equal(h.lines.filter((l) => /not a job/.test(l)).length, 3);
  });

  it("hands over a stop only for a job id", () => {
    const h = harness();
    h.link.start();
    h.last().events.open();
    for (const id of [jobId, "../settings", undefined]) {
      h.last().events.message(JSON.stringify({ type: "stop", id }));
    }
    assert.deepEqual(h.stops, [jobId]);
    assert.deepEqual(h.jobs, []);
    assert.equal(h.events(), 1);
    assert.equal(h.lines.filter((l) => /stop without a valid job id/.test(l)).length, 2);
  });

  it("hands over a notice of waiting jobs, taking only `true` as true", () => {
    const h = harness();
    h.link.start();
    h.last().events.open();
    for (const said of [
      { agent: true, verification: false },
      { agent: "true", verification: true },
      {},
    ]) {
      h.last().events.message(JSON.stringify({ type: "waiting", ...said }));
    }
    assert.deepEqual(h.waiting, [
      { agent: true, verification: false },
      { agent: false, verification: true },
      { agent: false, verification: false },
    ]);
    assert.equal(h.events(), 1);
  });

  it("ignores a stopped link's late events and dials no more", () => {
    const h = harness();
    h.link.start();
    const first = h.last();
    first.events.close(1006, undefined, undefined);
    h.link.stop();
    h.timers.advance(10_000);
    h.link.start();
    assert.equal(h.connections.length, 1);
    first.events.open();
    assert.deepEqual(first.sent, []);
    const g = harness();
    g.link.start();
    g.last().events.open();
    g.link.stop();
    assert.equal(g.last().terminated, true);
    assert.equal(g.timers.pending(), 0);
  });
});

describe("WorkerLink told to declare other counts", () => {
  const one = (jobs: number) =>
    ({ jobs, providers: ["claude" as const], verificationSlots: 1 });
  const said = (jobs: number) =>
    `{"type":"hello","station":{"jobs":${jobs},"providers":["claude"]},` +
    `"slots":{"claude":${jobs}},"verification":1,"alive":true,"waiting":true}`;

  it("sends hello again only when connected and something changed", () => {
    const h = harness();
    h.link.start();
    h.link.redeclare(one(2));
    h.last().events.open();
    assert.deepEqual(h.last().sent, [said(2)]);
    h.link.redeclare(one(2));
    assert.equal(h.last().sent.length, 1);
    h.link.redeclare(one(0));
    assert.equal(h.last().sent[1],
      '{"type":"hello","slots":{},"verification":1,"alive":true,"waiting":true}');
    h.last().events.close(1006, undefined, undefined);
    h.link.redeclare(one(1));
    h.timers.advance(1_000);
    h.last().events.open();
    assert.deepEqual(h.last().sent, [said(1)]);
  });

  it("sends nothing once it was stopped", () => {
    const h = harness();
    h.link.start();
    h.last().events.open();
    h.link.stop();
    h.link.redeclare(one(0));
    assert.equal(h.last().sent.length, 1);
  });

  it("says verifyOnly for a connection that takes only stages", () => {
    const stagesOnly = { jobs: 0, providers: [], verificationSlots: 2 };
    assert.equal(helloMessage({ ...stagesOnly, verifyOnly: true }),
      '{"type":"hello","slots":{},"verification":2,"alive":true,"waiting":true,' +
        '"verifyOnly":true}');
  });
});

describe("helloMessage", () => {
  it("sends no station when there is no job to take or no provider", () => {
    for (const declared of [
      { jobs: 0, providers: ["claude" as const] },
      { jobs: 2, providers: [] },
    ]) {
      assert.equal(helloMessage({ ...declared, verificationSlots: 1 }),
        '{"type":"hello","slots":{},"verification":1,"alive":true,"waiting":true}');
    }
  });
});

describe("realAfter", () => {
  it("runs once after the delay and can be cancelled", async () => {
    let ran = 0;
    realAfter(1, () => (ran += 1));
    realAfter(1, () => (ran += 10))();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(ran, 1);
  });
});

describe("dialWebSocket", () => {
  it("connects with the key, exchanges messages and pongs, and reports a refusal",
    async () => {
      const server = createServer();
      const wss = new WebSocketServer({ noServer: true });
      const received: string[] = [];
      server.on("upgrade", (request, socket, head) => {
        if (request.headers.authorization !== "Bearer good") {
          socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n");
          return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          ws.on("message", (data) => {
            received.push(String(data));
            ws.send(JSON.stringify({ type: "job" }));
            ws.send(Buffer.from([1, 2]), { binary: true });
          });
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      const url = `ws://127.0.0.1:${port}/hosts/connect`;

      const refused = await new Promise<unknown[]>((resolve) => {
        dialWebSocket(url, "bad", {
          open: () => assert.fail("opened"),
          message: () => assert.fail("message"),
          pong: () => assert.fail("pong"),
          close: (...args) => resolve(args),
        });
      });
      assert.equal(refused[0], 1006);
      assert.equal(refused[1], 401);
      assert.equal(typeof refused[2], "string");

      const messages: string[] = [];
      const closed = await new Promise<unknown[]>((resolve) => {
        let pongs = 0;
        const connection: Connection = dialWebSocket(url, "good", {
          open: () => {
            connection.send("hello");
            connection.ping();
          },
          message: (text) => messages.push(text),
          pong: () => {
            pongs += 1;
          },
          close: (...args) => resolve([...args, pongs]),
        });
        const check = setInterval(() => {
          if (messages.length === 2 && pongs === 1) {
            clearInterval(check);
            connection.terminate();
          }
        }, 5);
      });
      assert.deepEqual(received, ["hello"]);
      assert.deepEqual(messages, ['{"type":"job"}', ""]);
      assert.deepEqual(closed, [1006, undefined, undefined, 1]);
      wss.close();
      server.close();
    });
});
