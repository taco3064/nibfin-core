# `src/config`

Reads the repository's `.nibfin/settings.json`, resolves its role skills and installs its
declared tools. Owned by #669.

## Errors

`ConfigError { code, cause }` rejects the Job. `cause` keeps the original error.

- `CONFIG_INVALID`: `.nibfin/settings.json` is not JSON, breaks the schema (the message lists
  every problem with its JSON path), or does not resolve to a regular file inside the
  workspace.
- `CONFIG_SKILL_PATH_INVALID`: a skill path is unsafe or unusable; the message names the
  path and the reason.
- `TOOL_INSTALL_FAILED`: a tool could not be installed, or the cache is not usable.

## Schema

`readNibfinConfig(workspace, { builtInDir? })` reads
`<workspace>/.nibfin/settings.json`;
`parseNibfinConfig(text, skillNames)` validates text against the given skill names,
which `readNibfinConfig` discovers from `builtInDir` (see Role skills). A missing
file gives `{ tools: {}, skills: {}, models: {} }`: no tools, the built-in skills and no
models. A symlink is followed only when it stays inside the real workspace; a dangling
one is invalid, not missing. A path through a regular file, as when `.nibfin` is a file,
is missing.

The old root `.nibfin.json` is never read (Proposal R7.2). With the new file present it
has no effect. With only the old one, the settings are `CONFIG_INVALID` with a message
telling to move it to `.nibfin/settings.json`.

```json
{
  "offlineRequeueMinutes": 90,
  "waitForCi": false,
  "checks": ["npm ci", "npm run lint", "npm run typecheck"],
  "verify": {
    "test": { "run": "npm test" },
    "deploy": { "workflow": "deploy.yml" },
    "e2e": { "workflow": "e2e.yaml" }
  },
  "tools": { "node": "22.15.0", "python": "3.13.7", "go": "1.24.2" },
  "skills": { "deliver": { "mode": "extend", "path": "docs/deliver.md" } },
  "models": {
    "claude": { "scope": "sonnet", "deliver": "sonnet" }
  }
}
```

- Top level: only `tools`, `skills` and `models`, all optional objects, and the
  optional `offlineRequeueMinutes`, `waitForCi`, `verify` and `checks`.
- `waitForCi` (Proposal R7.16, R3.58): a boolean, `false` by default. `true` selects the
  traditional delivery mode, where the merge waits for the pull request's CI and
  delivery waits for CD; `false` selects verify-after-merge.
- `verify` (Proposal R7.15, R7.16): an object with at least one of the stages `test`,
  `deploy` and `e2e`. Each is exactly one of `{ "workflow": "<file name>" }` or
  `{ "run": "<command>" }`, with a non-empty string; `deploy` takes only `workflow`. A
  workflow is a bare file name in `.github/workflows/` that ends in `.yml` or `.yaml`.
  It has no effect with `waitForCi: true`, but is still checked. It is the one place
  where the file may name commands and workflows (Proposal R7.1). The verification line
  dispatches a `workflow` stage on GitHub, and runs a `test` or `e2e` command in a host's
  verification place (`src/verify/README.md`, "`run` stages"); `deploy` stays
  workflow-only. Whether the workflow exists is not checked here. Each stage also takes
  an optional `timeoutMinutes` (Proposal R3.79), a whole number of 1 or more, 15 when
  absent: how long it may run before it is cancelled and counted as failed
  (`src/verify/README.md`, "The limit of a stage"). A Nibfin image from before it rejects
  the key, so upgrade the hosts before a repository uses it.
- `checks` (Proposal R7.23, R3.59): a non-empty array of non-empty strings, the
  repository's lint, type-check and other fast-check commands, in any language. Under
  verify-after-merge the Writer and Acceptor are told to run them, and the Review stage
  runs them on the rebased head before a merge (`src/stages/README.md`, "Pre-merge
  recheck"). The recheck's checkout has no installed dependencies, so list the install
  command first when the checks need them. When absent, no recheck runs. The traditional
  mode does not use it.
- A Nibfin image from before `waitForCi`, `verify` or `checks` rejects them as unknown
  keys, so upgrade the hosts before a repository uses them.
- `offlineRequeueMinutes` (Proposal R7.14): a whole number of minutes, 1 or more, 60 by
  default. It is how long a host may stay offline before the Nibfin Worker takes back a
  job of this repository. The Worker reads it from the default branch (see "Offline limit"
  in `src/worker/README.md`); no Job uses it. So an invalid value alone rejects no Job:
  the Worker applies the default and shows a diagnostic in its `GET /status`. Every other
  mistake in the file rejects the Job as usual, and does not stop the Worker from using a
  valid value. `offline-requeue.ts` is the one definition of the setting that both use.
  A Nibfin image from before this setting rejects the key as unknown, so upgrade the hosts
  before a repository uses it.
- `tools`: only `node`, `python` and `go`, each an exact `x.y.z` string. Go also takes
  `x.y`, which must name a release called exactly `go<x.y>`: first releases up to Go
  1.20 have names like `go1.20`, without `.0`.
- `skills`: only the built-in skills (today `accept`, `deliver`, `repair`, `scope` and
  `shape`; Proposal R7.5), each exactly `{ mode, path }` with `mode` `extend` or
  `override` and `path` a string. Any other name is rejected as an unknown skill, with
  the list of the built-in skills.
- `models` (Proposal R7.11–R7.13): only the provider `claude` (any other key, such as `codex`, is an unknown
  provider and makes the file invalid), an object with the optional keys `scope`, `shape`, `deliver`, `accept`, `review` and
  `repair`. These kinds of work are a fixed list, separate from the skill names. A value
  is a model name that matches `modelPattern` in `src/agent/provider.ts`, the pattern
  nibfin-host uses for its own model setting: 1 to 100 letters, digits and `._:/[]-`,
  starting with a letter or digit. It goes to the CLI unchanged; Core keeps no list of
  models. The `claude` entries are validated and used when the Job runs `claude` (see Harness in
  `src/stages/README.md`). `models` never selects a provider.
- Any other key at any level is invalid, including the removed `allowedDomains` and
  `writerBackend`.

## Delivery

`delivery.ts` is the one definition of `waitForCi`, `verify` and `checks`.
`readSettingsAt` reads the whole validated file at a commit, and the module answers "which
mode, and which stages" as a `Delivery`: `{ mode: "traditional" }`, or
`{ mode: "verify-after-merge", stages? }`, where no `stages` means no verification line.

- `deliveryOf(config)` is for a caller that holds the parsed config, such as a stage
  with its base checkout's.
- `readDeliveryAt(client, repo, sha, { builtInDir? })` is for a caller without a
  checkout, such as the route. It reads `.nibfin/settings.json` at `sha` through the GitHub API
  and validates the whole file as a Job does. The caller passes a commit of the default
  branch; this is not checked. A 404 is followed by one read of the old root
  `.nibfin.json`: a 404 there gives the defaults, anything else there is
  `CONFIG_INVALID`. An answer that is not a
  regular file, or a file too large for GitHub to return, is `CONFIG_INVALID`. Any
  other failed read is `GITHUB_READ_FAILED`, never the defaults.

## Role skills

`resolveRoleSkill(role, config, { workspace, builtInDir? })` returns the skill text.
The built-in skill is `<builtInDir>/<role>/SKILL.md`; `builtInDir` defaults to Core's
own `skills/` beside `src/` and `dist/` (`defaultBuiltInDir`).

The built-in skills are discovered, not listed in code:
`readBuiltInSkillNames(builtInDir?)` returns the sorted names of the directories of `builtInDir` that hold a regular-file
`SKILL.md`, so a skill added to `skills/` is adjustable with no code change (#734).
A failure to read `builtInDir` itself keeps its original error. The names come only
from Core's own directory, never from the workspace. `resolveRoleSkill` rejects a
role that is not one of them with `CONFIG_INVALID`, naming the skills that exist.

- No setting: the built-in text.
- `extend`: the built-in text, a blank line, then the repository file.
- `override`: the repository file only. A missing file is an error; the built-in text
  is never used in its place.

The repository path must be relative, end in `.md`, contain no NUL, and resolve
(symlinks followed) to a regular `.md` file inside the real workspace, holding UTF-8
text. Skill text is prompt content only; it cannot change permissions or merge gates.

## Tools

`prepareTools(tools, { workspace, cacheDir, fetch?, run?, executables?, arch? })`
installs each declared tool and returns its `PATH` entries in the order Node.js,
Python, Go. Each entry is `<cacheDir>/<tool>/<version>/bin`.

- **Sources.** Only the publishers below; repository files never choose a source, and
  no repository code runs. Linux archives for `x64` or `arm64` (`process.arch`).
  - Node.js: `https://nodejs.org/dist/v<v>/node-v<v>-linux-<x64|arm64>.tar.gz`,
    checked against that release's `SHASUMS256.txt`.
  - Go: the `go<v>` release in `https://go.dev/dl/?mode=json&include=all`, its
    `linux` `amd64|arm64` `archive` file from `https://go.dev/dl/<filename>`
    (redirects followed), checked against the listed `sha256`.
  - Python: `uv python install <v>`, then `uv python find --managed-python <v>`.
- **Checksums.** The downloaded bytes are hashed before `tar -xzf` unpacks them
  (`--strip-components=1 --no-same-owner`). Only the publisher's checksum is trusted.
- **uv.** `UV_NO_CONFIG=1`, so no `uv.toml` or `pyproject.toml` can set a mirror;
  `UV_PYTHON_INSTALL_DIR` and `UV_PYTHON_BIN_DIR` point into the install directory.
  The interpreter that `find` prints must lie inside the new installation. `bin/`
  gets `python` and `python3` as relative symlinks to it.
- **Processes.** `tar` and `uv` run with `childEnvironment` from `src/agent`, so stage
  credentials and variables such as `UV_PYTHON_INSTALL_MIRROR` never reach them, and
  with a working directory inside the cache.
- **Cache.** `cacheDir` must be outside the workspace, also after symlinks are
  resolved. Versions are checked against the schema again before they become paths
  or URLs, and any filesystem failure while preparing the cache is
  `TOOL_INSTALL_FAILED` with the original cause. Each install fills a unique `<cacheDir>/<tool>/.<version>-*` directory and
  renames it to `<cacheDir>/<tool>/<version>`. Only that final directory counts as
  installed, so an existing one is reused without downloading and an interrupted
  temporary directory is ignored. A rename collision means another Job finished first;
  its directory is used. The Job removes its own temporary directory after any failure
  or collision, with `rm -rf` through `run`.
- **Agent jobs.** `run` there starts `tar`, `uv` and `rm` with the Claude login
  covered. When the cover cannot start, the error stays
  `AGENT_LOGIN_PROTECTION_FAILED` instead of becoming `TOOL_INSTALL_FAILED`. The
  downloaded archive is written only to a name nothing has.

`fetch` (default `globalThis.fetch`), `run` and `executables` (`tar`, `uv`) are
injectable. Tests use a fake publisher and fake processes; one test unpacks a small
archive with the system `tar`.

## Interfaces with other Issues

- #671 calls `readNibfinConfig` before any role runs and rejects the Job on
  `ConfigError` with its code and cause, then uses `resolveRoleSkill` and
  `prepareTools`. The `PATH` entries are for the agent's tool processes only: Core's
  own CLIs (agent CLIs, rulesync) keep running on the image's Node, started through
  Core's Node by absolute path, not through `env node` on the changed `PATH`.
- #666 ships `uv` in the image; `tar` comes with its base image.
