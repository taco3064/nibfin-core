# `src/agent`

Runs a role through an agent CLI. Owned by #668.

## CLI runner

`runAgent({ provider, workspace, prompt, home, model? })` runs Codex or Claude Code
headless in `workspace` and returns `{ exitCode, finalMessage }`.

`Provider` also holds `scripted`, the e2e test provider that runs no CLI; `runAgent`
takes only a `CliProvider` (`codex` or `claude`), and the stages run `scripted` in
process (see Scripted provider in `src/stages/README.md`). `providers` lists only the
CLI providers users are offered; `jobProviders` adds `scripted` for the Job context.
`usageLimitError` builds the usage-limit error both use.

- **Login.** `home` is the CLI's config home on the login volume, passed as
  `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Only the CLI reads its login there; Nibfin never
  opens credential files.
- **Environment.** The CLI, its login-status command and rulesync get only `PATH`,
  `HOME`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, the proxy variables (`HTTP_PROXY`,
  `HTTPS_PROXY`, `NO_PROXY` and their lowercase forms) and the config-home variable.
  Stage credentials such as `GITHUB_TOKEN` and `GH_TOKEN` never reach them.
  Claude Code's run and login-status command also get
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, set by Core rather than inherited.
  `childEnvironment(parent, extra)` builds this environment and is exported, so the
  tool installs in `src/config` (#669) use the same allowlist.
- **Run environment.** The optional `environment` adds variables to the CLI's own run
  only, below the inherited, provider and config-home variables, so it cannot override
  them; its login-status command and rulesync do not get it. The stages pass
  `PLAYWRIGHT_BROWSERS_PATH` in the tool cache this way (#716).
- **Tool `PATH`.** The optional `pathEntries` (the `.nibfin.json` tools from
  `prepareTools`, #671) go ahead of the inherited `PATH` for the CLI's own run only;
  its login-status command and rulesync keep the unmodified `PATH`. Before that
  change the CLI is resolved to an absolute command on the unmodified `PATH`
  (symlinks followed). A Node.js script, such as an npm-installed CLI's bin script
  (`.js`, `.mjs`, `.cjs` or a `#!` line running `node`), runs as `process.execPath`
  plus the script, so Core's CLIs never start on a repository's Node. Without
  entries nothing is resolved or changed.
- **Before start.** The optional `beforeStart` hook runs after rulesync and the
  config home are prepared and right before the CLI starts, so a stage can record
  the workspace the CLI will see (#671). A rejection stops the run.
- **Agent config.** When the workspace has `.rulesync/`, `rulesync --json generate`
  writes the provider's rules, MCP and skill files first. The written paths go to the
  repository's `info/exclude`, so they are never committed.
- **Trust.** Codex saves project trust itself through `--trust`. For Claude Code,
  `enableAllProjectMcpServers: true` is merged into `<home>/settings.json`, keeping
  every other key; the file is replaced atomically and left alone when already set.
- **Auto memory off.** Every role of every Job shares one config home, so each run
  turns the CLI's automatic memory off: Claude Code through
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, Codex through `-c features.memories=false`.
  Both apply to that run only and win over the config home; `settings.json` and
  `config.toml` are not changed for it, and existing memory files are left in place
  but not loaded (#694).
- **Prompt and output.** The prompt goes on stdin. The CLI's stdout and stderr are
  forwarded to the Job log unchanged.
- **Final message.** Claude Code: the `result` message of `--output-format stream-json`.
  Codex: the `-o` file, kept at `git rev-parse --git-path nibfin-last-message` and
  removed after the run.
- **Failures** throw `AgentError` and keep the CLI's exit code:
  - `AGENT_LOGIN_REQUIRED` with the re-login command `gh nibfin login --provider <p>`,
    when the stream reports a rejected login, or `claude auth status` /
    `codex login status` exits 1.
  - `AGENT_USAGE_LIMIT` when the provider's subscription usage limit stopped the run,
    with the reset time in `usageLimitReset` and in the message when the CLI reports
    it, or a message saying it did not (#704). Claude Code: the latest
    `rate_limit_event` before a non-zero exit has status `rejected` in
    `rate_limit_info`; a later `allowed` event clears it. The message names the
    `rateLimitType` (only when it matches `^[a-z_]+$`) and gives the integer
    `resetsAt` as ISO 8601 UTC. Codex: an `error` or `turn.failed` message containing
    "hit your usage limit" before a non-zero exit; the reset time is its "Try again at
    <time>." clause when that is at most 64 plain characters. No other CLI text is
    copied. A login signal wins over it, and the login-status command does not run for
    it. Nibfin does not wait, retry or poll: a person removes `pending` after the
    reset.
  - `AGENT_RUN_FAILED` for any other non-zero exit, or a run without a final message.
  - `AGENT_CONFIG_GENERATION_FAILED` with rulesync's exit code and output.
  - `AGENT_CONFIG_INVALID` when `settings.json` is not a JSON object.

Headless commands:

- `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 claude -p --output-format stream-json --verbose
--permission-mode bypassPermissions --model <model>` (default model `opus`)
- `codex exec --json --trust --dangerously-bypass-approvals-and-sandbox
-c features.memories=false -o <file> [-m <model>] -`

Bypass mode needs a non-root user in the container (#666). Executables are injectable
through `executables`; tests use fake CLIs written as small Node scripts under the
ignored `.test-tmp/` directory.
