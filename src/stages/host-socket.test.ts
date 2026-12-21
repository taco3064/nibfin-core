import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { testRoot } from "../agent/fake-cli.test.ts";
import { rejection } from "../github/fake-github.test.ts";
import { HostSocketError, postHost, refusalOf } from "./host-socket.ts";

/** A real HTTP server on a Unix socket under the ignored `.test-tmp/`. */
let dir: string;
let socket: string;
let server: Server;
const seen: Array<{ method?: string; url?: string; body: string }> = [];

before(async () => {
  await mkdir(testRoot, { recursive: true });
  dir = await mkdtemp(join(testRoot, "sock-"));
  socket = join(dir, "host.sock");
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: request.method, url: request.url, body });
      if (request.url === "/not-json") {
        response.end("plain");
      } else if (request.url === "/large") {
        response.end(JSON.stringify({ text: "x".repeat(70000) }));
      } else if (request.url === "/jobs") {
        response.writeHead(202);
        response.end(JSON.stringify({ job: "queued" }));
      } else {
        response.end(JSON.stringify({ token: "issued" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

describe("postHost", () => {
  it("posts JSON and reads the JSON answer with its status", async () => {
    const answer = await postHost(socket, "/jobs", { repo: "acme/app" });
    assert.deepEqual(answer, { status: 202, body: { job: "queued" } });
    assert.deepEqual(seen.at(-1), {
      method: "POST",
      url: "/jobs",
      body: JSON.stringify({ repo: "acme/app" }),
    });
  });

  it("posts an empty body without one", async () => {
    const answer = await postHost(socket, "/token");
    assert.deepEqual(answer, { status: 200, body: { token: "issued" } });
    assert.deepEqual(seen.at(-1), { method: "POST", url: "/token", body: "" });
  });

  it("fails on an answer that is not JSON or too large", async () => {
    for (const path of ["/not-json", "/large"]) {
      const error = await rejection(postHost(socket, path));
      assert.ok(error instanceof HostSocketError);
      assert.equal(error.code, "HOST_SOCKET_ANSWER_INVALID");
      assert.equal(error.message, `The job socket's answer to POST ${path} is not JSON`);
    }
  });

  it("fails when the socket is unreachable", async () => {
    const error = await rejection(postHost(join(dir, "missing.sock"), "/token"));
    assert.ok(error instanceof HostSocketError);
    assert.equal(error.code, "HOST_SOCKET_UNREACHABLE");
    assert.match(error.message, /^POST \/token on the job socket failed: /);
  });
});

describe("refusalOf", () => {
  it("keeps the host's or the Worker's code", () => {
    const error = refusalOf("/jobs", {
      status: 403,
      body: { code: "HOST_WAKE_OUT_OF_SCOPE", message: "no" },
    });
    assert.equal(error.code, "HOST_WAKE_OUT_OF_SCOPE");
    assert.equal(error.message, "POST /jobs on the job socket answered 403");
  });

  it("is HOST_SOCKET_ANSWER_INVALID without a code", () => {
    for (const body of [null, "x", { code: "lower" }, {}]) {
      const error = refusalOf("/token", { status: 500, body });
      assert.equal(error.code, "HOST_SOCKET_ANSWER_INVALID");
      assert.equal(
        error.message,
        "POST /token on the job socket answered 500 without a code",
      );
    }
  });
});
