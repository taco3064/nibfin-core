<p align="center">
  <img src="assets/nibfin-logo.png" alt="Nibfin" width="360">
</p>

<h1 align="center">Nibfin Core</h1>

<p align="center">The delivery engine of Nibfin: roles, stages, the Nibfin Worker, Nibfin MCP and the Job image.</p>

<p align="center">
  <a href="https://github.com/taco3064/nibfin-core"><b>Core</b></a> ·
  <a href="https://github.com/taco3064/gh-nibfin">gh nibfin</a> ·
  <a href="https://github.com/taco3064/nibfin-e2e">e2e</a> ·
  <a href="https://github.com/taco3064/nibfin-plugin">Plus</a> ·
  <a href="https://nibfin.com/">Website</a> ·
  <a href="https://claude.ai/directory/nibfin">Claude connector</a>
</p>

<p align="center">
  <a href="https://mcptry.com/servers/io.github.taco3064/nibfin"><img src="https://mcptry.com/badge/io.github.taco3064/nibfin" alt="mcptry"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/taco3064/nibfin-core"><img src="https://api.scorecard.dev/projects/github.com/taco3064/nibfin-core/badge" alt="OpenSSF Scorecard"></a>
</p>

## Nibfin

Nibfin delivers software from a Proposal without anyone watching: it opens Issues for
the rules, designs and builds each change, reviews and merges it, and checks the result
end to end against the Proposal. All state lives in Git and GitHub.
With the [Nibfin connector](https://claude.ai/directory/nibfin), you can plan work and
follow delivery from Claude.

| Repository | Role |
| --- | --- |
| [nibfin-core](https://github.com/taco3064/nibfin-core) | Delivery engine: the Scope, Shape, Deliver and Accept roles, the stages, the Nibfin Worker, Nibfin MCP, the Claude Code plugins and the Job image |
| [gh-nibfin](https://github.com/taco3064/gh-nibfin) | `gh nibfin`, the GitHub CLI extension: stations, repository setup, status and the Dashboard; also the docs website |
| [nibfin-e2e](https://github.com/taco3064/nibfin-e2e) | End-to-end acceptance of Core and gh nibfin against the Proposal |
| [nibfin-plugin](https://github.com/taco3064/nibfin-plugin) | Nibfin Plus, the optional App that files alerts, upgrades and errors as Issues |

## This repository

Core is the engine behind Nibfin. It holds the `nibfin` CLI that runs inside every
Job (routing and the Scope, Shape, Deliver, Accept and repair stages), the role skills,
and the Job image published as `ghcr.io/taco3064/nibfin`.
It also holds the [Nibfin Worker](src/worker/README.md), which receives GitHub's webhooks
and hands jobs to the connected stations, and Nibfin MCP, the part of the Worker that
Claude connects to.
Nobody installs Core directly: `gh nibfin` sets a repository up and its Jobs pull
this image.

The [Claude Code plugin](plugin/README.md) to draft and edit a Proposal, plan work and publish it as Issues also lives here, as does the separate [station plugin](plugin-station/README.md) that sets up and upgrades the station.

## Documentation

Usage, setup and how Nibfin works are on the [website](https://nibfin.com/).
Details for contributors, such as the layout, checks and the Job image, are in
[docs/development.md](docs/development.md).

## License

[FSL-1.1-ALv2](LICENSE.md): free to use, change and share for any purpose except
offering a competing commercial product or service. Each version becomes Apache 2.0
two years after its release.
