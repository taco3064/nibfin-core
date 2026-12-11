# Nibfin plugin for Claude Code

[Nibfin](https://taco3064.github.io/gh-nibfin/) delivers software from a Proposal:
numbered product rules. This plugin helps you write the first one and keep it current,
through the Nibfin MCP server.

## Install

In Claude Code:

```
/plugin marketplace add taco3064/nibfin-core
/plugin install nibfin@nibfin
```

Or in one step from your terminal:

```sh
claude plugin install nibfin --marketplace taco3064/nibfin-core
```

Then run `/mcp`, choose the `nibfin` server and sign in.

## Skills

| Skill | What it does |
| --- | --- |
| `/nibfin:draft-from-code` | Reads your local repository and drafts a Proposal from it |
| `/nibfin:draft-new-project` | Drafts a Proposal for a new project from your answers |
| `/nibfin:import-proposal` | Converts an existing file or Notion page and imports it |
| `/nibfin:edit-proposal` | Changes a stored Proposal, and shows its versions and export |

Each draft or change is shown to you first and written only after you confirm it.

## What the plugin runs, sends and fetches

**It runs no program of its own.** It holds the skills and one server configuration:
no hooks, scripts, local servers or packages.

**One remote MCP server**, `https://nibfin-worker.tabacotaco.workers.dev/mcp`, run by
Nibfin on Cloudflare Workers. The plugin connects to nothing else.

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
| `proposal_edit` | The rule, record and title text you confirmed |
| `proposal_versions`, `proposal_diff`, `proposal_export` | A project id and versions |
| `import_proposal` | The markdown of the Proposal being imported |

A preview of a change sends the same content as the change, and the server writes
nothing for it.

**Other tools of the server.** The same server also offers Nibfin's tools for projects
(rename, add or remove a repository), setup and stations, answering Nibfin's questions,
reading your repositories and Issues, showing the Dashboard's views of your Issues,
repositories and stations, upgrading your station or changing its jobs, providers and
installations, planning and publishing Issues, filing requests, and pausing and
resuming Issues. No skill here calls them; Claude Code may when you ask it to.

**What you read stays local** unless you ask to store it: when drafting from code,
Claude Code reads your files, and only the text you confirm goes to the server. A Notion
page is read through your own Notion connector, not by this plugin.

What the server stores, for how long and how to delete it is in the
[privacy policy](https://taco3064.github.io/gh-nibfin/privacy/).

## License

[FSL-1.1-ALv2](https://github.com/taco3064/nibfin-core/blob/main/LICENSE.md).
