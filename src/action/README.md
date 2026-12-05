# `src/action`

Core's JavaScript Action: the step of nibfin-core's e2e notify workflow
(`.github/workflows/nibfin-e2e-notify.yml`), which runs on a GitHub-hosted runner
where the Nibfin image is not used. The Action lives in `action/` at the repository
root: `action/action.yml` (`runs.using: node24`, `runs.main: main.mjs`) and the
committed bundle `action/main.mjs`. The workflow calls it as
`taco3064/nibfin-core/action@main`.

## Command

The `command` input must be `repository-dispatch`; anything else is
`STAGE_INPUT_INVALID`. The runner gives each input as `INPUT_<NAME>` (upper cased,
hyphens kept); the Action reads them from its environment, with no `@actions/core`.

- `repository-dispatch` (inputs `token`, `repository`, `event-type`, `payload`): sends
  the `repository_dispatch` event `event-type` to `repository` (`<owner>/<repo>`) with
  `payload`, a JSON object, as its `client_payload` (`dispatchRepository` in
  `src/github/workflow-dispatch.ts`). The notify workflow uses it to ask nibfin-e2e to
  retest a delivered Issue (Proposal R8.17). The target, the event type and the
  payload come from the workflow, so Core's code names no repository of Nibfin's own
  (R8.23). It prints `Sent <event-type> to <owner>/<repo>`; the log names the event
  and the repository, never the payload.

The command exits 0 when it sent the event, and 1 when an input is invalid or GitHub
could not be read or written; the log then has the failure's code and message, never
an input's value.

Every GitHub call goes through Core's client (`connectClient`): up to 3 retries with
Core's delays and rate-limit waits, log lines that name the call and path only. The
Action reads only its environment and GitHub, never the workspace.

## Source and bundle

- `inputs.ts` reads and checks the inputs; `run.ts` connects them to Core's modules
  and the log; `main.ts` is the entry point. The rules themselves live in their Core
  modules.
- The Action imports module files only: never the `src/stages/index.ts` or
  `src/route/index.ts` barrels, and nothing under `src/cli/`, `src/config/` or
  `src/workflows/`, whose paths are built from `import.meta.url` and point at files the
  bundle's location does not have.
- `npm run bundle:action` builds (`tsc -p tsconfig.build.json`) and bundles
  `dist/action/main.js` with `rollup` (`action/rollup.config.mjs`: ES output, Node
  resolution preferring built-ins, CommonJS for Octokit's `bottleneck`) into the single
  file `action/main.mjs`. Run it after changing anything the Action imports and commit
  the result.
- CI runs `npm run bundle:action` and fails when `action/` then differs from the
  commit, as GitHub's own `check-dist` does. `action/main.mjs` is generated output:
  ESLint ignores it, like `dist/`.
- `image.yml` runs for every change under `action/`, so each commit that changes the
  Action has an image of that revision (R8.1). The image does not ship the Action.
