# Nibfin plugin for Claude Code

[Nibfin](https://nibfin.com/) delivers software from a Proposal:
numbered product rules. This plugin helps you start a project, write the first
Proposal and keep it current, plan work from a discussion and publish it as Issues, and
improve how Nibfin delivers it, through the Nibfin MCP server.

## Sign in

After you install the plugin, open Claude Code's MCP menu, choose the `nibfin` server
and sign in. In the Claude app or on claude.ai, open Customize > Connectors and choose
Connect for Nibfin.

## Skills

| Skill | What it does |
| --- | --- |
| `/nibfin:start-project` | Creates the repository, adds it to the Nibfin App, writes the Proposal and settings, and publishes the first Issues |
| `/nibfin:draft-from-code` | Reads your local repository and drafts a Proposal from it |
| `/nibfin:draft-new-project` | Drafts a Proposal for a new project from your answers |
| `/nibfin:import-proposal` | Converts an existing file or Notion page and imports it |
| `/nibfin:edit-proposal` | Changes a stored Proposal, and shows its versions and export |
| `/nibfin:plan-work` | Plans work from a discussion, keeps the plan in a local file, has it reviewed and publishes it as Issues |
| `/nibfin:improve-delivery` | Finds repeated fixes and costly stages in recent work and drafts changes to the settings, guidance or Proposal |

Each draft or change is shown to you first and written only after you confirm it.
Publishing creates Issues, Blocked by edges and the `scope` label in your repositories
with your own GitHub token, only after you confirm the preview.

`start-project` and `improve-delivery` also ask Claude to run GitHub's own `gh` and
`git` on your machine. They read freely, and change something only after you confirm:
`gh repo create` for a new repository, and a branch and pull request for repository
settings that you review and merge. Where Claude can use a browser you are signed in to,
it may take the same steps, and set who can open Issues, on github.com instead, also
only after you confirm.

## What the plugin runs, sends and fetches

**One remote MCP server**, `https://mcp.nibfin.com/mcp`, run by
Nibfin on Cloudflare Workers. The plugin connects to nothing else; the `gh` and `git`
commands and browser steps above talk to GitHub as you. It has no hooks,
scripts, local servers or packages.

**Sign-in** is the MCP authorization flow of Claude Code: the server sends you to GitHub
to authorize the Nibfin App. The server then acts with your GitHub user token, so it can
do no more than you can on GitHub and the App's installation allows. The plugin holds no
API key or token and never touches your Claude login.

**Tools the skills call:**

| Tool | What is sent |
| --- | --- |
| `projects` | The installation to list |
| `project_create` | A project name and a repository name |
| `proposal_read`, `proposal_search` | A project id, rule ids, sections or a search text |
| `proposal_edit` | The rule, record and title text you confirmed, and the impact entries: rule ids, repository names, whether each must change, and the reason |
| `proposal_versions`, `proposal_diff`, `proposal_export` | A project id and versions (a version whose impact is read) |
| `import_proposal` | The markdown of the Proposal being imported, whole or in parts, or the SHA-256 of the staged file |
| `scope_guide` | Nothing |
| `next_steps` | The repositories to check, or none for all of yours |
| `setup`, `init` | An account or a repository; `init` also sends the hash of the plan you agreed to |
| `view_repo`, `view_hosts` | A repository or an installation, and filters |
| `quality_metrics`, `usage_summary`, `issue_usage`, `issue_read` | A repository or project, a period and your time zone, or an Issue |
| `docs_search`, `docs_read` | A search text or a docs page |
| `repo_tree`, `repo_read`, `code_search`, `issue_search` | A repository, path, ref, query, state or labels |
| `publish_plan`, `publish_apply` | The manifest you confirmed: plan id, conclusion, Issue titles, bodies, Assignees and edges; `publish_apply` also sends the hash |

A preview of a change sends the same content as the change, and the server writes
nothing for it, except for an import sent in parts: the server keeps the parts, which
change nothing in the project, until the file is imported, part 1 is sent again, the
project's last repository leaves the installation or the App is removed.

**Other tools of the server.** The same server also offers Nibfin's tools that no skill
here calls: who you are signed in as, projects (rename, add or remove a repository),
managing the machines that run your Jobs, answering Nibfin's questions, showing
the Dashboard's views of your Issues, serving installations,
filing requests, and pausing and resuming Issues. Claude Code may call them when you ask
it to.

**What stays local, and what does not.**

- Files Claude Code reads from your local checkout stay local. Only the text you
  confirm goes to the server.
- Code and Issues read through `repo_tree`, `repo_read`, `code_search` and
  `issue_search` are fetched by the server from GitHub with your token and pass through
  it to the chat. The server neither stores nor logs them.
- The inventory file of `plan-work` is written only on your machine.
- Issue text you confirm for publishing is sent to the server and published to GitHub.
- A Notion page is read through your own Notion connector, not by this plugin.

What the server stores, for how long and how to delete it is in the
[privacy policy](https://nibfin.com/privacy/).

## License

[FSL-1.1-ALv2](https://github.com/taco3064/nibfin-core/blob/main/LICENSE.md).
