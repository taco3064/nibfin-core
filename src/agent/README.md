# `src/agent`

Runs a role through an agent CLI. Owned by #668.

## Running the agent CLI

`runAgent({ provider, workspace, prompt, schema, home, model?, resume? })` runs Claude Code
headless in `workspace` and returns
`{ exitCode, finalMessage, structured, session }`.

`Provider` also holds `scripted`, the e2e test provider that runs no CLI; `runAgent`
takes only a `CliProvider` (`claude`), and the stages run `scripted` in
process (see Scripted provider in `src/stages/README.md`). `providers` lists only the
CLI providers users are offered; `jobProviders` adds `scripted` for the Job context.
`usageLimitError` builds the usage-limit error both use.

- **Login.** `home` is the CLI's config home on the login volume, passed as
  `CLAUDE_CONFIG_DIR`. Only the CLI reads its login there; Nibfin never
  opens credential files.
- **Environment.** The CLI, its login-status command and rulesync get only `PATH`,
  `HOME`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `JAVA_HOME`,
  `RUSTUP_HOME`, `CARGO_HOME`, `GOPATH`, the proxy variables (`HTTP_PROXY`,
  `HTTPS_PROXY`, `NO_PROXY` and their lowercase forms) and the config-home variable.
  Stage credentials such as `GITHUB_TOKEN` and `GH_TOKEN` never reach them.
  Claude Code's run and login-status command also get
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `FORCE_PROMPT_CACHING_5M=1`, set by Core
  rather than inherited.
  `childEnvironment(parent, extra)` builds this environment and is exported, so the
  tool installs in `src/config` (#669) use the same allowlist.
- **Run environment.** The optional `environment` adds variables to the CLI's own run
  only, below the inherited, provider and config-home variables, so it cannot override
  them; its login-status command and rulesync do not get it. The stages pass
  `PLAYWRIGHT_BROWSERS_PATH` in the tool cache this way (#716).
- **Tool `PATH`.** The optional `pathEntries` (the `.nibfin/settings.json` tools from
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
- **Structured result.** `schema` is the role's result JSON Schema. Claude Code gets
  it inline as `--json-schema <JSON>`; `structured` is the `structured_output` of the
  latest `result` event whose `is_error` is not true. No file is written for it.
- **Session and resume.** `session` is the session id the CLI reported: Claude Code's
  `session_id` of its `system/init` and `result` events. With `resume` the run continues
  that session with the same flags (schema, auto-memory switch and prompt-cache switch
  included) and adds `--resume <session>`. A resumed run skips rulesync,
  `prepareHome` and `beforeStart`, so the agent config and the workspace a stage
  recorded stay as they were; the environment is built the same way.
- **Agent config.** When the workspace has `.rulesync/`, `rulesync --json generate`
  writes the provider's rules, MCP and skill files first. The written paths go to the
  repository's `info/exclude`, so they are never committed.
- **Trust.** `enableAllProjectMcpServers: true` is merged into `<home>/settings.json`, keeping
  every other key; the file is replaced atomically and left alone when already set.
- **Auto memory off.** Every role of every Job shares one config home, so each run
  turns the CLI's automatic memory off: Claude Code through
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. It applies to that run only and wins over the
  config home; `settings.json` is not changed for it, and existing memory files are left in place
  but not loaded (#694).
- **Prompt cache.** Every Claude Code run, resumed runs included, gets
  `FORCE_PROMPT_CACHING_5M=1`, so the main conversation and its sub agents use the
  5-minute prompt cache instead of the 1-hour one a subscription login gets by default
  on the main conversation (Proposal R6.34). Runs work without a person and rarely
  pause longer; one that does writes its cache again. The switch ranks above the cache
  times in `settings.json` (`promptCacheTtl`, `subagentPromptCacheTtl` and the
  cache-time variables in its `env` block), and Core does not change that file for it.
  Known limit: an `env` block in a settings file overwrites the variables the CLI
  inherits, so one that sets `FORCE_PROMPT_CACHING_5M` itself to an off value cancels the
  switch.
- **Prompt and output.** The prompt goes on stdin. The CLI's stderr is forwarded to
  the Job log unchanged. Its stdout, the event stream, is not copied there: it holds
  tool results (file contents, command output, fetched pages, MCP responses), which
  can carry a credential, and Job logs can be public. Core writes its own summary
  instead (`log.ts`): the session start with its id; each tool call by name and its
  outcome (`ok` or `error`); the agent's own text messages; the CLI's API retries, usage-limit
  reports and error texts; the final result with its subtype, turns, duration,
  errors, result text and structured output. The
  session end also shows the four token counts. Tool
  inputs, tool results, search queries and the agent's thinking are never printed,
  and other events print nothing. A stdout line that is not JSON is the CLI's own
  output and is printed as it is. Every printed text is split at `\n`, `\r` and
  `\r\n`, where the GitHub runner ends a line, and each line starts with
  `[agent] `, so agent text cannot issue a workflow command (a line starting with
  `::`). Stages still read the full stream in memory for the login, usage-limit,
  session and result signals. The failed-Job log tails that the Writer, Acceptor,
  Scope and repair prompts read therefore hold these summaries, not tool results.
- **Token usage.** `AgentResult.usage`, and `usage` on every `AgentError` thrown after
  the CLI started, hold per model the uncached input, cache read, cache write and
  output tokens read from the stream (`usage.ts`, Proposal R6.36); a count the
  provider does not report stays absent. `partial` marks a run without a final
  report.
  - Claude Code: the `result` message's `modelUsage`, which covers sub agents. A
    resumed run reports the whole conversation, so `previousUsage` (the first run's) is
    taken off. Without a `result`, or when an error `result` carries only zeros while
    earlier messages reported tokens (a crashed session), the run is partial and
    counted from the `assistant` messages' `usage`, once per message id; there the
    output count is understated, sub agents are missing and nothing is taken off.
- **Final message.** The `result` message of `--output-format stream-json`. Empty when the
  CLI gave none.
- **Exit 0 without a result.** A run that exits 0 without a structured result or a
  final message returns with `structured: undefined`; the stage decides (see Results
  in `src/stages/README.md`). So does a Claude Code run whose latest `result` event has
  subtype `error_max_structured_output_retries`, whatever its exit code, unless a
  login signal or a usage-limit rejection was seen in the same run.
- **Failures** throw `AgentError` and keep the CLI's exit code:
  - `AGENT_LOGIN_REQUIRED` with the re-login command `gh nibfin login claude`,
    when the stream reports a rejected login, or `claude auth status` exits 1.
  - `AGENT_USAGE_LIMIT` when the provider's subscription usage limit stopped the run,
    with the reset time in `usageLimitReset` and in the message when the CLI reports
    it, or a message saying it did not (#704). Claude Code: the latest
    `rate_limit_event` before a non-zero exit has status `rejected` in
    `rate_limit_info`; a later `allowed` event clears it. The message names the
    `rateLimitType` (only when it matches `^[a-z_]+$`) and gives the integer
    `resetsAt` as ISO 8601 UTC. No other CLI text is
    copied. A login signal wins over it, and the login-status command does not run for
    it. Nibfin does not wait, retry or poll: a person removes `pending` after the
    reset.
  - `AGENT_RUN_FAILED` for any other non-zero exit.
  - `AGENT_CONFIG_GENERATION_FAILED` with rulesync's exit code and output.
  - `AGENT_CONFIG_INVALID` when `settings.json` is not a JSON object.

Headless commands:

- `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 FORCE_PROMPT_CACHING_5M=1 claude -p
--output-format stream-json --verbose --permission-mode bypassPermissions
--json-schema <schema JSON> --model <model> [--resume <session>]` (default model `opus`)

Bypass mode needs a non-root user in the container (#666). Executables are injectable
through `executables`; tests use fake CLIs written as small Node scripts under the
ignored `.test-tmp/` directory.
