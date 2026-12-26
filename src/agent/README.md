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
  opens credential files. Nothing the agent or the repository runs can reach it (see
  [Login protection](#login-protection)).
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
- **Official programs.** The CLI and rulesync start as `/usr/local/bin/claude` and
  `/usr/local/bin/rulesync`, and Git as `/usr/bin/git`, never as found on the `PATH`.
- **Tool `PATH`.** The optional `pathEntries` (the `.nibfin/settings.json` tools from
  `prepareTools`, #671) go ahead of the inherited `PATH` for the CLI's run and the
  commands it starts only;
  its login-status command and rulesync keep the unmodified `PATH`. Before that
  change the CLI is resolved to its real file (symlinks followed). A Node.js script, such as an npm-installed CLI's bin script
  (`.js`, `.mjs`, `.cjs` or a `#!` line running `node`), runs as Core's own Node
  plus the script, so Core's CLIs never start on a repository's Node.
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

Every run also gets `--settings <the run's settings>` and, with linked root skills,
`--add-dir <their copy>`, and starts through the login guard.

Bypass mode needs a non-root user in the container (#666). Executables are injectable
through `executables`; tests use fake CLIs written as small Node scripts under the
ignored `.test-tmp/` directory.

## Login protection

In every agent job, Claude Code uses the station owner's login, and nothing else in the
job can read or change it: not the agent's commands or file tools, Git hooks, MCP
servers, or programs and files named by the repository's settings, skills, commands,
output styles or plugins. There is no setting to turn it off (Proposal R6.37–R6.48).
The programs Core starts itself in the job are covered too (see
[Commands Core starts itself](#commands-core-starts-itself)).
It also keeps the user settings and the credential variables listed in
`image/login-guard/credential-variables` from commands. It is **not a complete security
boundary**; the limits are listed below.

### How it works

The image holds the scripts of `image/login-guard` in `/usr/lib/nibfin-guard`, an
unchanged copy of its own loader, libraries and a few programs (`build.sh`),
`bubblewrap` and Claude Code's managed settings. `login-guard.ts` builds each run's
input and `runAgent` starts the CLI through `run`:

- **Claude Code's view.** In a user and mount namespace of its own, the root folder is
  built again. Every mount gets `nosymfollow`, so no link is followed wherever it lies,
  and `noexec`, except the unchanged copy, the CLI's folder, `node` and the guard's
  folder. `/proc` shows only Claude Code's own process. All capabilities are dropped.
- **Commands.** Before anything is restricted, `run` keeps a second namespace with the
  job's normal view. Managed settings make Claude Code start every command line, stdio
  MCP servers included, through `exec` (`CLAUDE_CODE_SHELL_PREFIX`), and its shell
  snapshot through `shell/bash`. Both enter that namespace and run `bwrap`, which
  covers the login folder with an empty one; only `projects`, `shell-snapshots` and
  `session-env` are bound back (and the owner's `skills`, `rm-guard` and the copy of
  the linked skills, read-only). `git` and `gh`, which Claude Code runs by name, go the
  same way. Commands use the job's ordinary programs, libraries, `/proc` and links.
- **An organization's server-managed settings** replace the image's managed file,
  except its `env`. So each run carries the protections itself: the file's deny rules
  as `--disallowedTools`, which also hold under `allowManagedPermissionRulesOnly`, and
  in its `--settings` no hooks, no auto memory and none of the owner's plugins.
- **Loader variables.** `nsenter` and `bwrap` start with the login still in reach, so
  `LD_*` and the other variables that make the loader or the C library load code are
  held back from them and set again for the command, behind the cover.
- **Certificates in the login folder.** A command finds the owner's certificate
  authorities there, read-only; a file that holds a private key stays covered.
- **Stopping a command.** Claude Code's reduced `/proc` does not show a command's
  processes, so `supervise` kills them when Claude Code kills the wrapper. A command
  that ends by itself leaves its processes, such as a local server, running.
- **The owner's values.** Each run's `--settings` file fixes the credential helper
  settings and the variables of `fixed-variables` (addresses and regions, provider
  switches, proxies, certificates, and those that would make Claude Code read a file into
  every command or print its requests) and of `region-variables` (the per-model Vertex
  regions, which the image build reads from the installed CLI and fails on a name of
  another form), to the owner's value from the login's `settings.json`, else
  the job's, else nothing, so a repository cannot change them, also not during the job.
  The owner's certificate folders become one bundle, as they hold links.
- **The owner's helpers** run with the login in reach, so each starts from an empty
  environment with the job's and the owner's values only, never the repository's.
- **Trust.** Claude Code gets a private copy of the login's `.claude.json`
  without any workspace trust mark; what it writes there during a job is not kept.
- **MCP servers.** `guarded-mcp.ts` writes the run's servers to a private file and
  Claude Code starts with `--strict-mcp-config`, so it loads only that file and never
  opens `.mcp.json` itself: what Core judged is what runs, whatever a command writes
  meanwhile. The file holds the owner's servers of user and local scope and those of
  `.mcp.json`, less those turned off in `disabledMcpjsonServers`. A repository server
  keeps its connection fields only (no `headersHelper`); one that refers to a
  credential variable is turned off, and so are all of them when `.mcp.json` is a link
  or is not a JSON object. The job log says so.
- **Linked root skills.** At the job's first run, Core lists the skills of
  `.claude/skills` that need a link to load. Each run copies them with their links
  resolved, inside the commands' namespace, into a folder passed with `--add-dir`.
- **Start check.** Before every run, `check` confirms the views with a harmless marker
  file. A failure is `AGENT_LOGIN_PROTECTION_FAILED`: no agent runs, and there is no
  unprotected fallback.

`claude auth status` starts the same way, in `/`, so no repository settings apply.

Commands run as Core's user and can signal its processes, so Core's Node, rulesync and
the guard's `node` ignore `SIGUSR1` (`--disable-sigusr1`): Node would otherwise open its
inspector and run a command's code with the login in reach.

#### Commands Core starts itself

The declared `checks`, Core's Git calls, rulesync and the tool installs can all run code
the repository controls, so in an agent job each starts through
`image/login-guard/core-command` (`commands.ts`):

- The script runs `bwrap` from the unchanged copy in the job's normal view, with the
  same cover as for Claude Code's commands. Nothing is bound back into the login folder.
- A step behind the cover reports on descriptor 3 that the program is about to start.
  Without that report the program did not run, whatever the exit code: the job stops
  with `AGENT_LOGIN_PROTECTION_FAILED`. Otherwise the program's own exit code is
  returned, 128 plus the number for a signal.
- Core's writes to the repository's `info/exclude` and its recursive removals run
  behind the cover, so a planted link does not lead them to the login. A downloaded
  tool archive and the next-action file are written as new files.
- Verification jobs, the host and the login containers have no login in reach and
  start programs as they are. No setting chooses this.
- Programs that gain rights when started, such as `sudo` in a project image, do not
  work here either, so also not in `checks`.

### What is turned off or limited

- Claude Code hooks from every source (repository, skills, plugins, files added during
  the job and the owner's own), and claude.ai connectors. Git hooks run.
- Symbolic links for Claude Code itself, everywhere in the container: a linked
  `CLAUDE.md`, command, output style or skill does not load, nor do links the project
  image provides or links in the owner's Claude folder; its Read tool refuses a linked
  file. Commands follow all links. Exception: root skills that need a link at the start
  of the job, up to 256 MiB together.
- A linked file inside an otherwise ordinary skill: commands can read it, Read refuses it.
- With a linked `.claude`: everything behind it except skills.
- A workspace whose `.git` points outside it: Git works for commands, and Claude Code
  may load ordinary skills of that other repository. Linked skills there do not load.
- For Claude's Read tool, `/bin`, `/sbin`, `/lib` and `/lib64` show only Nibfin's copies
  (the image's files are under `/usr`), and `/proc` shows only Claude Code's process.
- Plugins from marketplaces, the owner's included, with their language servers.
- `headersHelper` of every MCP server, the owner's included, and Claude Code's auto
  memory and Bash sandbox.
- MCP servers of the repository that refer to a credential variable, and MCP servers
  from anywhere but the three places above, such as plugins and agent files.
- Repository values for the helpers and variables fixed above, including `PATH` in the
  `env` of the repository's settings.
- Edits by the file tools in the login folder.
- Programs Claude Code starts outside the wrapper: only the unchanged copy, `node` and
  the `git` and `gh` shims. The owner's credential helpers can use these; a helper script
  in the login folder is started through one of them, such as `bash <file>`. A helper
  that calls another program of the image does not work in jobs.
- Project images that change one of the files the image check compares.

Claude Code also takes no Anthropic profile or token federation from a file in the
job's home: without the owner's own `ANTHROPIC_CONFIG_DIR` there is no profile folder.
A Vertex station without `GOOGLE_APPLICATION_CREDENTIALS` gets no home folder for
Claude Code, so it signs in from the machine's metadata server, not from a file in the
home. The commands keep their home.

### Known limits

- Each command has its own user namespace, so one command cannot inspect an earlier
  command's processes under `/proc`; it can still signal them.
- Commands, MCP servers included, get no variable of `credential-variables`, also not
  one that a server definition or the repository's settings give a value of their own.
- An organization's server-managed settings still run their own hooks, and a variable
  they set wins over the one the image's managed file sets.
- Programs that gain rights when started, such as `sudo` in a project image, do not
  work in commands.
- Other values in the `env` of the owner's own Claude settings stay readable for
  commands.
- Flaws in the kernel, Podman, `bubblewrap` or Claude Code are not covered.
- Neither is what an agent does with the network.
- Commands run as the same user as Claude Code: they can end its process and write in
  the folders bound back. Neither gives access to the login.

The image's container test (`.github/scripts/login-guard-test.sh`) runs the built CLI
against these routes with a fake login before the image is published.
