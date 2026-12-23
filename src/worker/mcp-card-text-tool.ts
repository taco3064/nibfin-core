// The read-only MCP tool `card_text` (Proposal R14.35): the keys and English text of the
// in-chat cards' fixed strings, which the user's Claude translates and passes to a card
// tool as `labels`. It is apart from those tools' descriptions so that no description
// grows with the table. It reads the published view file as `resources/read` does, calls
// no GitHub API, uses no token and stores nothing.
import { readMcpApp } from "./mcp-app.ts";
import { inputs, type Tool, toolResult } from "./mcp-tools.ts";

export const cardTextTool: Tool = {
  definition: {
    name: "card_text",
    title: "Read card text",
    description: "The fixed English text of the cards that `view_person`, " +
      "`view_repo`, `view_hosts` and `view_delivered` open. `strings` is an object " +
      "from each key to its text. When the user does not write in English, call this " +
      "once in a conversation, then pass `labels` to those tools: an object from " +
      "these keys to their translations into the language the user writes in. " +
      "Translate only these texts and keep every `{…}` placeholder as it is. Never " +
      "translate data such as Issue titles, repository names, users or comments. " +
      "When `strings` is empty, leave `labels` out.",
    inputSchema: inputs(),
    annotations: { readOnlyHint: true },
  },
  // A view that cannot be served or has no usable table is not an error: the cards
  // still work, in English.
  run: async ({ deps, env, count }) => {
    const view = await readMcpApp(deps, env, count);
    const strings = view.html === undefined ? undefined : view.strings;
    return toolResult(strings === undefined
      ? {
          strings: {},
          message: "The cards' text is not available now. Leave `labels` out; the " +
            "cards then show English.",
        }
      : { strings });
  },
};
