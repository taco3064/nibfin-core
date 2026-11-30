<p align="center">
  <img src="assets/nibfin-logo.png" alt="Nibfin" width="360">
</p>

<h1 align="center">Nibfin Core</h1>

<p align="center">The delivery engine of Nibfin: roles, stages, workflows and the Job image.</p>

<p align="center">
  <a href="https://github.com/taco3064/nibfin-core"><b>Core</b></a> ·
  <a href="https://github.com/taco3064/gh-nibfin">gh nibfin</a> ·
  <a href="https://github.com/taco3064/nibfin-e2e">e2e</a> ·
  <a href="https://taco3064.github.io/gh-nibfin/">Website</a> ·
  <a href="https://taco3064.github.io/gh-nibfin/live/">Live</a>
</p>

## Nibfin

Nibfin delivers software from a Proposal without anyone watching: it opens Issues for
the rules, designs and builds each change, reviews and merges it, and checks the result
end to end against the Proposal. All state lives in Git and GitHub.

| Repository | Role |
| --- | --- |
| [nibfin-core](https://github.com/taco3064/nibfin-core) | Delivery engine: the Scope, Shape, Deliver and Accept roles, the stages, the workflows and the Job image |
| [gh-nibfin](https://github.com/taco3064/gh-nibfin) | `gh nibfin`, the GitHub CLI extension: runners, repository setup, status and the Dashboard |
| [nibfin-e2e](https://github.com/taco3064/nibfin-e2e) | End-to-end acceptance of Core and gh nibfin against the Proposal |

## Status

No release yet. The previous implementation is kept for reference at the tag
`legacy-2026-11-23`.

## What is here

- The `nibfin` CLI that runs inside every Job: routing, the Scope, Shape, Deliver,
  Accept and repair stages, and the agent runner.
- The role skills (`skills/`) and the workflow templates (`templates/`).
- The Job image, built in the cloud and published as `ghcr.io/taco3064/nibfin`.

Users do not install Core: [gh nibfin](https://github.com/taco3064/gh-nibfin) sets up a
repository and its Runners, and the Jobs pull this image.

## Documentation

- [Website](https://taco3064.github.io/gh-nibfin/): how Nibfin works and how to set it up.
- [docs/development.md](docs/development.md): layout, checks, the Job image and browsers.
- [src/stages/README.md](src/stages/README.md): what each stage does.
- [docs/nibfin-callers.md](docs/nibfin-callers.md): the workflows Nibfin's own
  repositories run.

## Development

Use Node.js 24 and npm.

```sh
npm ci
npm run check   # typecheck and lint
npm test
npm run build
```
