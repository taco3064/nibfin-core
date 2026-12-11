// The MCP tools that command the user's own hosts (Proposal R14.15). Each calls the
// installation's object with the user's GitHub token, as `gh nibfin` does, so it can do
// no more than the user may (R14.1); the object checks everything and keeps the
// records (`host-commands.ts`).
import { type CommandName, isCommandId } from "./command.ts";
import { hostName } from "./hosts.ts";
import { WorkerError } from "./http.ts";
import { askInstallation } from "./installation-object.ts";
import { type Arguments, type Tool, type ToolContext, toolResult } from "./mcp-tools.ts";

/** The object's answer to a request on `path` of the installation named in `args`. */
async function ask(
  { env, origin }: ToolContext,
  token: string,
  { installation }: Arguments,
  path: string,
  body?: object,
): Promise<object> {
  const method = body === undefined ? "GET" : "POST";
  const answer = await askInstallation(
    env, origin, installation!, token, path, method, body);
  return toolResult(answer as object);
}

const installation = {
  type: "integer" as const,
  minimum: 1,
  description: "The installation's id, as whoami lists it",
};

const confirm = " Run it with mode plan first and show the user its result; run it " +
  "with mode apply only after the user confirms. It answers a command id; read the " +
  "result with host_command. A state of run_on_host means the user must run the " +
  "given command in a terminal on that host.";

/** A tool that sends one command; `argument` names its value, if it takes one. */
function commandTool(
  name: string,
  command: CommandName,
  description: string,
  argument?: {
    name: "jobs" | "provider" | "target_installation";
    schema: Tool["definition"]["inputSchema"]["properties"][string];
  },
): Tool {
  return {
    definition: {
      name,
      description: description + confirm,
      inputSchema: {
        type: "object",
        properties: {
          installation,
          host: { type: "string", description: "The name of your host" },
          ...(argument === undefined ? {} : { [argument.name]: argument.schema }),
          mode: {
            type: "string",
            enum: ["plan", "apply"],
            description: "plan previews the command; apply runs it",
          },
        },
        required: [
          "installation",
          "host",
          ...(argument === undefined ? [] : [argument.name]),
          "mode",
        ],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: command === "remove_provider",
      },
    },
    run: async (context, token, args) => {
      const value = argument === undefined ? null : args[argument.name];
      const path = `/hosts/${context.userId}/${hostName(args.host)}/commands`;
      return ask(context, token, args, path, { command, value, mode: args.mode });
    },
  };
}

export const hostTools: readonly Tool[] = [
  commandTool(
    "host_upgrade",
    "upgrade",
    "Updates gh-nibfin and nibfin-host on your own host.",
  ),
  commandTool(
    "host_jobs",
    "jobs",
    "Sets how many jobs your own host runs at once.",
    {
      name: "jobs",
      schema: {
        description: "1 to 64, or auto",
        anyOf: [{ type: "integer", minimum: 1, maximum: 64 }, { const: "auto" }],
      },
    },
  ),
  commandTool(
    "host_remove_provider",
    "remove_provider",
    "Removes a provider from your own host; removing the last one stops nibfin-host.",
    { name: "provider", schema: { type: "string", description: "claude or codex" } },
  ),
  commandTool(
    "host_serve_installation",
    "serve_installation",
    "Makes your own host serve another Nibfin App installation.",
    {
      name: "target_installation",
      schema: {
        type: "integer",
        description: "The id of the installation to serve",
      },
    },
  ),
  {
    definition: {
      name: "host_command",
      description: "The state and result of a host command, kept 24 hours.",
      inputSchema: {
        type: "object",
        properties: {
          installation,
          id: { type: "string", description: "The command id a host tool answered" },
        },
        required: ["installation", "id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    run: async (context, token, args) => {
      if (!isCommandId(args.id)) {
        const message = "No such command; command records are kept 24 hours";
        throw new WorkerError(404, "COMMAND_NOT_FOUND", message);
      }
      return ask(context, token, args, `/commands/${args.id}`);
    },
  },
];
