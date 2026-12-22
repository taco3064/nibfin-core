// What the MCP tools that act on Issues are made of. Unlike the other tools, whose
// arguments are held to their schema before they run (`mcp-tools.ts`), these read their
// arguments themselves, so that a bad one is answered as a failed tool that says what is
// wrong.
import { WorkerError } from "./http.ts";
import type { ToolContext } from "./mcp-tools.ts";

export type Arguments = Record<string, unknown>;

/**
 * One entry of `tools/list` and what a `tools/call` of it runs with the user's GitHub
 * token. A `WorkerError` it throws is answered as a failed tool.
 */
export interface IssueTool {
  definition: {
    name: string;
    /** Short display name for clients, plain English; `name` stays the identifier. */
    title: string;
    description: string;
    inputSchema: object;
    annotations: object;
  };
  checksArguments: true;
  run: (context: ToolContext, token: string, args: Arguments) => Promise<object>;
}

export function invalid(message: string): WorkerError {
  return new WorkerError(400, "ARGUMENTS_INVALID", message);
}

/** `params.arguments` of a call, which must be an object. */
export function argumentsOf(value: unknown): Arguments {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid("arguments must be an object");
  }
  return value as Arguments;
}

export function onlyKeys(args: Arguments, keys: readonly string[]): void {
  const other = Object.keys(args).find((key) => !keys.includes(key));
  if (other !== undefined) {
    throw invalid(`unknown argument ${other}`);
  }
}

/** The characters GitHub allows in an owner and a repository name. */
const repoName = /^[A-Za-z0-9_-]{1,39}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

export function repoArgument(value: unknown): string {
  if (typeof value !== "string" || !repoName.test(value)) {
    throw invalid("repo must be owner/name");
  }
  return value;
}

/** The largest number GraphQL's `Int` holds. */
const maxIssue = 2 ** 31 - 1;

export function issueArgument(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maxIssue) {
    throw invalid("issue must be a positive integer");
  }
  return value as number;
}

export function textArgument(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw invalid(`${name} must be a string`);
  }
  return value;
}

/** `confirm` of a tool that previews first (Proposal R5.21): false when left out. */
export function confirmArgument(value: unknown): boolean {
  if (value !== undefined && typeof value !== "boolean") {
    throw invalid("confirm must be a boolean");
  }
  return value === true;
}

export const repoSchema = { type: "string", description: "owner/name" };
export const issueSchema = { type: "integer", minimum: 1 };
export const confirmSchema = {
  type: "boolean",
  default: false,
  description: "true only after the user agreed to the preview",
};

/** How a tool that previews first tells the model to get the user's consent. */
export const previewFirst =
  "Call it without confirm first: it writes nothing and returns a preview. Show the " +
  "preview to the user, and call again with confirm: true only after they agree.";
