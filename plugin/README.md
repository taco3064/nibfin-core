# Nibfin plugin for Claude Code

[Nibfin](https://taco3064.github.io/gh-nibfin/) delivers software from a Proposal:
numbered product rules. This plugin helps you write the first one and keep it current,
and plans work from a discussion and publishes it as Issues, through the Nibfin MCP
server.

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
| `/nibfin:plan-work` | Plans work from a discussion, keeps the plan in a local file and publishes it as Issues |

Each draft or change is shown to you first and written only after you confirm it.
Publishing creates Issues, Blocked by edges and the `scope` label in your repositories
with your own GitHub token, only after you confirm the preview.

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
| `scope_guide` | Nothing |
| `repo_tree`, `repo_read`, `code_search`, `issue_search` | A repository, path, ref, query, state or labels |
| `publish_plan`, `publish_apply` | The manifest you confirmed: plan id, conclusion, Issue titles, bodies, Assignees and edges; `publish_apply` also sends the hash |

A preview of a change sends the same content as the change, and the server writes
nothing for it.

**Other tools of the server.** The same server also offers Nibfin's tools for projects
(rename, add or remove a repository), setup and stations, answering Nibfin's questions,
<<<<<<< HEAD
reading your repositories and Issues, showing the Dashboard's views of your Issues,
repositories and stations, upgrading your station or changing its jobs, providers and
installations, planning and publishing Issues, filing requests, and pausing and
resuming Issues. No skill here calls them; Claude Code may when you ask it to.
=======
showing the Dashboard's views of your Issues,
repositories and stations. No skill here calls them;
Claude Code may when you ask it to.
>>>>>>> 518de48 (Add the plan-work skill to plan and publish work from a chat)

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
[privacy policy](https://taco3064.github.io/gh-nibfin/privacy/).

## License

[FSL-1.1-ALv2](https://github.com/taco3064/nibfin-core/blob/main/LICENSE.md).
