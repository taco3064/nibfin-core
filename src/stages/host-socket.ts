// Core's side of the job socket nibfin-host serves in a Worker-route job container
// (src/host/job-socket.ts): `POST /token` renews the job's installation token, and
// `POST /jobs` relays a wake to the Worker. The host already retries its Worker calls
// (Proposal R4.37), so each call here is one request.
import { request } from "node:http";

/**
 * A job-socket call that failed, with the host's or the Worker's own code (Proposal
 * R1.14), or Core's `HOST_SOCKET_UNREACHABLE` or `HOST_SOCKET_ANSWER_INVALID`.
 */
export class HostSocketError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HostSocketError";
    this.code = code;
  }
}

/** One answer of the job socket: its status and parsed JSON body. */
export interface HostAnswer {
  status: number;
  body: unknown;
}

/** Sends one request to the job socket; tests replace it. */
export type HostPost = (socket: string, path: string, body?: unknown) =>
  Promise<HostAnswer>;

/** The largest answer read from the socket. */
const maxAnswerBytes = 65536;

/**
 * `POST <path>` on the Unix socket `socket`, with `body` as JSON when given. A
 * connection failure is `HOST_SOCKET_UNREACHABLE`; an answer that is not JSON is
 * `HOST_SOCKET_ANSWER_INVALID`. A non-2xx answer is returned, not thrown.
 */
export const postHost: HostPost = (socket, path, body) =>
  new Promise((resolve, reject) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const sent = request(
      {
        socketPath: socket,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(text),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= maxAnswerBytes) {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            if (size > maxAnswerBytes) {
              throw new Error("too large");
            }
            resolve({ status: response.statusCode!, body: JSON.parse(raw) });
          } catch {
            reject(new HostSocketError(
              "HOST_SOCKET_ANSWER_INVALID",
              `The job socket's answer to POST ${path} is not JSON`,
            ));
          }
        });
      },
    );
    sent.on("error", (error) => {
      reject(new HostSocketError(
        "HOST_SOCKET_UNREACHABLE",
        `POST ${path} on the job socket failed: ${error.message}`,
      ));
    });
    sent.end(text);
  });

const codePattern = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The failure a refused answer stands for, with the host's or the Worker's own code
 * (Proposal R1.14) when the body has one, else `HOST_SOCKET_ANSWER_INVALID`.
 */
export function refusalOf(path: string, answer: HostAnswer): HostSocketError {
  const { code } = (typeof answer.body === "object" && answer.body !== null
    ? answer.body
    : {}) as { code?: unknown };
  if (typeof code === "string" && codePattern.test(code)) {
    const message = `POST ${path} on the job socket answered ${answer.status}`;
    return new HostSocketError(code, message);
  }
  return new HostSocketError(
    "HOST_SOCKET_ANSWER_INVALID",
    `POST ${path} on the job socket answered ${answer.status} without a code`,
  );
}
