# Nibfin station plugin for Claude Code

Sets up, changes, upgrades and checks your [Nibfin](https://taco3064.github.io/gh-nibfin/)
station on your own machine with the local `gh nibfin` commands.

## Install

In Claude Code:

```
/plugin marketplace add taco3064/nibfin-core
/plugin install nibfin-station@nibfin
```

The skill is `/nibfin-station:station`.

## What it runs

**The `station` skill runs commands on your machine**, through Claude Code's Bash tool,
each behind Claude Code's permission prompt. They are `gh nibfin status`,
`gh nibfin station add`, `gh nibfin station remove`, `gh nibfin upgrade` and
`gh extension upgrade nibfin` (with `--dry-run` first). It previews each change on your
machine and runs it only after you confirm. It never runs `gh auth login`, `gh nibfin login`, `sudo` or a
device flow: it shows those commands for you to run in your own terminal. When `gh` or
the extension is missing, it shows you the steps to install them.

The command lines it runs and their output, including any `--code` you give, are part of
your Claude Code conversation and are read by Claude like any other tool output. Nothing
from that output is sent to the Nibfin MCP server or the Worker. `gh nibfin` itself talks
to GitHub and the Nibfin Worker as its documentation describes. The plugin has no hooks,
scripts, local servers, MCP server configuration or packages.

## Another host of your own

The steps for a host that is not this machine need the Nibfin MCP server, from the
Nibfin connector or the `nibfin` plugin. The steps on this machine do not.

| Tool | What is sent |
| --- | --- |
| `whoami` | Nothing |
| `host_upgrade`, `host_jobs` | An installation id, a host name and the value (none, or the job count) |
| `host_remove_provider` | An installation id, a host name, the provider and the mode (plan or apply) |
| `host_command` | An installation id and a command id |

`host_upgrade` and `host_jobs` run without a preview, as soon as you ask.
`host_remove_provider` previews first and runs only after you confirm.

What the server stores, for how long and how to delete it is in the
[privacy policy](https://taco3064.github.io/gh-nibfin/privacy/).

## Distribution and license

This plugin is distributed from nibfin-core's own marketplace only.

[FSL-1.1-ALv2](https://github.com/taco3064/nibfin-core/blob/main/LICENSE.md).
