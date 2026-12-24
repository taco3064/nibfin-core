// The MCP tools that command the user's own hosts (Proposal R14.15). Each calls the
// installation's object with the user's GitHub token, as `gh nibfin` does, so it can do
// no more than the user may (R14.1); the object checks everything and keeps the
// records (`host-commands.ts`).
import { type CommandName, isCommandId } from "./command.ts";
import { unansweredAfter } from "./command-progress.ts";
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

const direct = " It runs at once, with no preview. Call it once when the user asks " +
  "for this change.";

const previewed = " Run it with mode plan first and show the user its result; run it " +
  "with mode apply only after the user confirms.";

const answered = " It answers a command id; read the result with host_command. A state " +
  "of run_on_host means the user must run the given command; say it is a step for " +
  "their own terminal on that host. " +
  "A command can take minutes; do not send it again while it has no result.";

/**
 * A tool that sends one command; `argument` names its value, if it takes one. Upgrading
 * and setting the job count apply at once and take no mode; the other commands are
 * previewed and applied only after the user confirms.
 */
function commandTool(
  name: string,
  title: string,
  command: CommandName,
  description: string,
  argument?: {
    name: "jobs" | "provider" | "target_installation";
    schema: Tool["definition"]["inputSchema"]["properties"][string];
  },
): Tool {
  const runsAtOnce = command === "upgrade" || command === "jobs";
  const mode = {
    type: "string" as const,
    enum: ["plan", "apply"],
    description: "plan previews the command; apply runs it",
  };
  return {
    definition: {
      name,
      title,
      description: description + (runsAtOnce ? direct : previewed) + answered,
      inputSchema: {
        type: "object",
        properties: {
          installation,
          host: { type: "string", description: "The name of your host" },
          ...(argument === undefined ? {} : { [argument.name]: argument.schema }),
          ...(runsAtOnce ? {} : { mode }),
        },
        required: [
          "installation",
          "host",
          ...(argument === undefined ? [] : [argument.name]),
          ...(runsAtOnce ? [] : ["mode"]),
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
      const sent = { command, value, mode: runsAtOnce ? "apply" : args.mode };
      return ask(context, token, args, path, sent);
    },
  };
}

export const hostTools: readonly Tool[] = [
  commandTool(
    "host_upgrade",
    "Upgrade host",
    "upgrade",
    "Updates gh-nibfin and nibfin-host on your own host.",
  ),
  commandTool(
    "host_jobs",
    "Set host job count",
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
    "Remove host provider",
    "remove_provider",
    "Removes a provider from your own host. Removing the last one takes the station " +
      "out of service: it waits for running jobs, stops nibfin-host and removes its " +
      "service, revokes and deletes the host's keys, removes hosting connections (only " +
      "a new code renews them) and the relay that runs commands from here, and removes " +
      "the shared resource limit and autostart entry when no other station on the " +
      "machine needs them. The provider's login stays. To use the host again, the user " +
      "runs gh nibfin station add claude on it.",
    { name: "provider", schema: { type: "string", description: "claude" } },
  ),
  commandTool(
    "host_serve_installation",
    "Serve another installation",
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
      title: "Read host command result",
      description: "Reads a host command: whether it finished, how it ended and its " +
        "result. state pending: there is no result yet; do not report success or " +
        "failure. Read progress (sent, running, queued, unanswered or unknown) and " +
        "tell the user its message, with picked_up_at when present. unknown usually " +
        "means that the station runs an older version or takes commands for more " +
        "than one installation. A command can take minutes when the station has to " +
        "pull or check an image, and longer when it waits for running jobs to end, " +
        "as an upgrade does. Meanwhile read the same command again later and do not " +
        "send it again. Do not conclude that the relay is broken while progress is " +
        "running, queued, sent or unknown. Only unanswered, after " +
        `${unansweredAfter}, points to a missing or stopped relay or an offline ` +
        "station, and those are likely causes, not certain ones. " +
        "state finished: read outcome. succeeded: the change ran; show the " +
        "read-back, including any item it does not confirm. preview_ready: nothing " +
        "has changed; show preview.plan when there is one and follow preview.next. " +
        "refused: the station did not run it; show the code and message. failed: it " +
        "did not succeed; show the code and message. auth_needed or login_needed: the " +
        "change did not complete because an authorization or a login is missing. For " +
        "refused, failed, auth_needed and login_needed alike, when result.command is " +
        "present, give the user that exact command to run in their own terminal " +
        "on that host; after running it they can ask for the change again. " +
        "host_removed: the last provider was removed and the host removed itself, as " +
        "asked. Records are kept 24 hours.",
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
