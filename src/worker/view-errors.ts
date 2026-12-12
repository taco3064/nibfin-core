// How the MCP views say why a part of them was not read: the part carries its error
// and the rest is answered.
import { WorkerError } from "./http.ts";
import { OutOfRoom } from "./subrequests.ts";

export interface OpError {
  code: string;
  message: string;
}

export const outOfRoom: OpError = {
  code: "SUBREQUESTS_LIMITED",
  message: "This request has no subrequest left to read it",
};

/**
 * Why a part of a view was not read. A refused token, a used up quota and anything
 * unexpected are thrown on, as they end the whole call.
 */
export function unread(error: unknown): OpError {
  if (error instanceof OutOfRoom) {
    return outOfRoom;
  }
  if (error instanceof WorkerError && error.code !== "USER_TOKEN_INVALID") {
    return { code: error.code, message: error.message };
  }
  throw error;
}
