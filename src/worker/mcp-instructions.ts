// The server instructions `initialize` gives the model, the same with and without a
// sign-in. Clients may cut them at 2,048 characters, and some may not pass them to the
// model at all, so the tool replies lead a user through the setup on their own too.
import { pluginPage } from "./user-steps.ts";

export const instructions = [
  "These notes apply only when the user wants to install, set up or start using " +
    "Nibfin.",
  "",
  "Setup has four steps, in this order:",
  "1. Nibfin App: `setup` returns the install link. The user installs the App on " +
    "GitHub and chooses the account and repositories.",
  "2. Repository: `init` runs in this chat. It returns a plan first and applies it " +
    "only after the user agrees.",
  "3. Station: the user runs the terminal commands that `setup` returns, on their " +
    "own machine.",
  "4. First Issue: a Proposal can be written in this chat. `publish_plan` previews " +
    "the first Issue and `publish_apply` publishes it after the user confirms.",
  "",
  "`setup` also returns the next step and the steps left, for an account or a " +
    "repository. After each step, tell the user the next one.",
  "",
  "At the start, tell the user two things:",
  "- A station needs a machine that stays on, with `gh` and Podman installed. In " +
    "its terminal the user authorizes the Nibfin App a second time and signs in to " +
    "Claude. Both are separate from the sign-in of this connector.",
  "- Drafting a Proposal from local code, creating a repository, and changing " +
    "protected files or repository settings other than those `init` sets are done " +
    "in Claude Code with the Nibfin MCP plugin. It is recommended to add it during " +
    `setup, from its page (${pluginPage}). A user who already has it can skip this.`,
  "",
  "Every confirmation a tool asks for still applies.",
].join("\n");
