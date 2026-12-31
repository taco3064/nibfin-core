# nibfin-host

nibfin-host is the service of a station (工作站): it runs on each user host and executes the jobs of that user's Nibfin
(Proposal R5.7, R5.79, R6.33). It keeps one outbound WebSocket to a Nibfin Worker
(`src/worker/README.md`) for each App installation it serves: every one its owner registered repositories in, and
those of customers it hosts for (R5.97, see "Connections"). It receives jobs and runs each one in rootless Podman from
the Nibfin image: it checks out, pulls
the image, runs `podman run` and cleans up. Then it reports a failure on the Issue and acks the
job. It ships in the Nibfin image as `nibfin host …`; gh-nibfin installs it as a
rootless Podman quadlet (a systemd user service).

## Commands

| Command | What it does |
| --- | --- |
| `nibfin host run` | The service, the quadlet's command. SIGTERM closes the link and leaves running job containers alone; the next start re-attaches to them. |
| `nibfin host status [--follow]` | Prints `status.json`; `--follow` prints it again on every change (`fs.watch`, no polling). |
| `nibfin host status --usage` | Prints the usage records by connection (see "Usage records"). |
| `nibfin host log <job id>` | Prints the job's log, of whichever connection ran it. |

gh-nibfin and the Dashboard run `status` and `log` through `podman exec` on every platform,
inside `podman machine` included.

## Files

Everything lives under `NIBFIN_HOST_DIR`, an absolute host path that the quadlet mounts
into the nibfin-host container at the same path, so the paths nibfin-host hands to
Podman are valid on the host.

| Path | Written by | Content |
| --- | --- | --- |
| `settings.json` | gh-nibfin | The settings below; read once at start, so a change needs a restart (R6.26). Only the image cleanup before an agent job reads the file again, to keep the image it names |
| `host-key` | gh-nibfin (`station add`), mode 0600 | The host key of the default connection's Worker |
| `host-keys/<connection id>` | the operator, mode 0600 | The host key of a named connection's Worker |
| `status.json` | nibfin-host | The status feed below |
| `commands/runner.json` | the runner | The runner's version (see "Commands from MCP") |
| `commands/<id>.json` | nibfin-host | A command for the runner |
| `commands/<id>.started.json` | the runner | When the runner started the command |
| `commands/<id>.result.json` | the runner | What the command gave |
| `usage.jsonl` | nibfin-host | The usage records below |
| `connections/<connection id>/{jobs,logs}` | nibfin-host | A named connection's job directories and logs |
| `connections/<connection id>/tools` | nibfin-host | A hosting connection's tool cache |
| `logs/<id>.log` | nibfin-host | One job's log, kept 7 days |
| `jobs/<id>/workspace`, `jobs/<id>/out` | nibfin-host | One job's checkout and output directory, removed after its ack |

`settings.json`:

```json
{
  "worker": "https://<worker host>",
  "installation": 789,
  "user": 123,
  "instance": "optional",
  "name": "<host name>",
  "image": "ghcr.io/taco3064/nibfin@sha256:… or a tag",
  "slots": 4,
  "providers": { "claude": { "model": "optional" } },
  "verificationSlots": 1,
  "cgroupSlice": "nibfin.slice",
  "cgroupPath": "/user.slice/user-1000.slice/user@1000.service/nibfin.slice",
  "containerLimits": true,
  "jobMemory": "2g",
  "slotLimit": 3,
  "connections": [
    { "id": "org", "kind": "own", "worker": "https://<worker host>", "installation": 1010, "user": 123 },
    { "id": "acme", "kind": "hosting", "worker": "https://<worker host>", "installation": 1011, "user": 456, "slotLimit": 1 }
  ]
}
```

- `worker` is the Worker's `https:` origin (R2.11); `installation` is the id of the Nibfin
  App installation, a positive integer; `user` is the GitHub user id this instance runs
  for (R5.75). Together they are the **default connection**. `user` is always required;
  `worker` may be absent only when `connections` is not empty, and `installation` is
  required with it.
- `connections` is optional and lists the **named connections**, one per further
  installation (see "Connections"). Each has an `id` (the pattern of `instance`, below,
  and unique without regard to case), the Worker's `worker` origin, the `installation`
  id, the `user` id the host's registration there belongs to, an optional `kind` and an
  optional `slotLimit`. gh-nibfin writes `kind`: `own` for another installation of the
  station's user, `hosting` (also when the key is absent) for a customer's. An `own`
  connection's `user` must equal the top-level `user`, so that a customer's installation
  marked `own` by mistake never gets the owner's login or tool cache. Any other `kind`,
  or an `own` connection of another user, is `HOST_SETTINGS_INVALID`. No two connections may name the same Worker and installation; several
  installations of one Worker are fine.
- `slotLimit`, at the top level for the default connection or in a named one, is
  optional: how many concurrent jobs and verification places together that connection's
  jobs may hold at once, 1 to 64 (R5.98).
- `instance` is optional and names this instance, so that hosts of one user on one
  machine keep their job containers apart (R8.30). It is 1 to 64 characters matching
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` and is case-sensitive; any other value, `null`
  and the empty text included, is `HOST_SETTINGS_INVALID`. Leave the key out for a
  host without a name. It is fixed for the life of an instance: containers already
  started keep their label. It grants nothing and is not sent to the Worker.
- `slots` is the station's number of concurrent jobs, 1 to 64: how many agent jobs run
  at once, all providers together (R5.79).
- `providers` names at least one of `claude` or `scripted` (R8.26); only these
  settings choose a provider (R4.17). An optional `model` applies to every stage of that
  provider's jobs, before any model the repository's `.nibfin/settings.json` names;
  without it that file or Core's default decides (R6.26, R6.27, R7.11). The providers'
  order is the order `hello` sends. A provider's old `slots` (0 to 64) may stay,
  so that an earlier nibfin-host still reads the file; it is ignored here.
  A leftover `codex` entry, which Nibfin no longer supports, is skipped without being
  read, with one log line, and the station keeps serving its other providers (R5.107);
  in the old form its `slots` do not count. When none is left, the station has no
  provider: 0 concurrent jobs, and the log says to run `gh nibfin station add claude`.
- `verificationSlots` is optional: how many verification stages (`verify` commands,
  R7.15) this station runs at once, 0 to 64, 1 when absent. They are apart from the
  concurrent jobs (R5.94). Any other value is `HOST_SETTINGS_INVALID`.
- `cgroupSlice` and `cgroupPath` name the user's systemd slice that holds the resource
  budget (R6.2): its unit name and its full cgroup path, whose last segment is that
  name. The slice is what `podman run` takes; a build gets a leaf cgroup under the path. Both are present, or both absent where the platform has no such slice (R6.3).
- `containerLimits` is optional, `true` when absent: whether job containers may get a
  process limit and verification ones a lower CPU weight (`false` on WSL).
- `jobMemory` is optional, `2g` when absent: what one job is expected to need, which
  Core checks before it runs an agent (R6.3).
- **Old form.** A file without the top-level `slots` is read until the release after the
  switch (R5.105). Each provider then needs its `slots`; the concurrent jobs are their
  sum, at most 64, and a provider with 0 is left out. There is no slice.
  `containerLimits` is `limits.enabled` (default `true`) and `jobMemory` is
  `limits.memory`, `3g` when the file does not set it. The rest of `limits` is
  validated and not used. `limits` is ignored in the new form.
- A malformed file stops the service with `HOST_SETTINGS_INVALID`, naming the field but
  not its value. A missing or malformed key file of any connection is
  `HOST_KEY_INVALID`.

Each host key is read into memory only. It is sent only as `Authorization` to its own
connection's `worker` origin, under `/installations/<installation>`, with redirects
refused, and never reaches another Worker or installation,
an environment, an argument, a job container or a log.

## Connections

Each connection has its own link, host key and jobs (R5.97). All of them share the
station's concurrent jobs and its verification places.

The default connection is the station owner's. A named connection is of one of two
kinds (`kind` in `settings.json`):

- An **own connection** serves another installation in which the station's user
  registered repositories, such as an organization beside a personal account (R5.56).
  Like the default connection it declares the station's concurrent jobs and verification
  places, sends no `verifyOnly` and runs every kind of job. Its agent jobs use the
  station's provider login and model, its agent and verification jobs the `nibfin-tools`
  cache, and its builds the default connection's project images (see "Project images").
- A **hosting connection** serves a customer's installation, registered with an
  operator's code (R5.98, R5.99). Its tool cache and image builds are its own (R5.100).
  What it runs depends on its Worker's answer (below).

**A hosting connection without the answer** runs only verification stages (R5.102): it
declares no agent jobs and sends `"verifyOnly": true`, and any other new job it is sent
is acked with `JOB_INVALID` and never run. A container of it sees only its own job
directory and its connection's tool cache, and mounts no login.

**With the answer.** When the customer's code named repositories, the Worker tells the
station after each `hello` that it may run their agent jobs (see "Worker link"). No
setting does this. The connection then declares the station's concurrent jobs and
providers, leaves out `verifyOnly` and runs every kind of job of those repositories
(R5.102): `scope`, `shape`, `deliver`, `review` and `repair`, the light jobs and the
verification stages. An agent job uses the station's model and the Provider login of the
system user who runs the station, and the connection's own tool cache, job directories
and logs. Verification stages and light jobs get no login. A login that is missing, or
ends during a job, stops the job as `AGENT_LOGIN_REQUIRED` does on any station: after the
customer has signed in on the station and `pending` is removed from the Issue, the stage
is done again. The answer holds for one socket; a new one waits for its own.

**One customer's login per system user.** When the station has any other connection
(the default one, an own one or a second hosting one), the login would be shared between
customers, so agent jobs of an answered hosting connection are refused with
`HOST_LOGIN_SHARED`. They are not acked and wait at the Worker; the service log and the
connection's entry in `status.json` show the code. Its verification stages and light jobs
run, and the other connections work as before. The jobs run after a restart with this
connection as the only one, or go back to the Worker's queue when the station is revoked.

nibfin-host sees only its own `NIBFIN_HOST_DIR`, so it cannot detect another station of
the same system user, which would share the login volume. The operator therefore:

- gives each such customer a system user of its own that runs only this station;
- has the customer sign in there with the unmodified Claude Code;
- removes that login before the station gets another connection, as an own connection's
  agent jobs would otherwise use it.

Every named connection, own ones included, has job directories, logs, container names
and a container label of its own. The start-up sweep and each stop find a connection's
containers by these, so a job is reported only to the Worker that sent it. All
connections run as the host's OS user, in its rootless Podman and network.

A hosting connection needs a Worker that knows `verifyOnly`. An earlier Worker gives a
host registered with a code no work, and may send a host registered otherwise light
jobs, which are refused as above. A Worker that sends no answer leaves the connection
without one.

Changing a connection's kind needs a restart. Its containers stay findable, as their
label does not depend on the kind. Project images it built as a hosting connection stay
until the official image changes.

**Shared places.** An agent job takes one of the concurrent jobs, whatever its
provider, which the Worker chose, and a verification stage job a verification
place; light jobs take none. A job starts at once when a place of its kind is free and
its connection is under its `slotLimit`. Otherwise it **waits** on the station, in
arrival order across connections, and starts when a place frees; one held back only by
its own connection's limit does not delay other connections' jobs. A replay of a job the
host has keeps its place. A job that has already started, found by the start-up sweep or
replayed with its container still there, takes its place at once, even past the total. A
place is freed when the job leaves the host (after its ack), or when a stopped job's
container is removed; a held job keeps its place. A job of a kind the station has no
place of at all does not wait. Nothing about waiting jobs is stored: after a restart the
Worker's replay sends them again.

A job that still waits in its Worker's queue has not reached the station, so each Worker
says for which kinds of place one waits (see "Worker link"). Waiting jobs and these
**turns** form one line, in the order the station learned of them; a connection has at
most one turn of each kind. After every change the station walks the line, again until
nothing more starts: a job that fits takes its place, and a turn that fits **keeps** a
free place for its connection. An entry of a connection at its `slotLimit` is passed
over and keeps its position. A turn is no job: it counts against no limit, holds back
none of its own connection's jobs and is not shown in the status, where a kept place
counts as free. A job that arrives from a connection with a turn of its kind takes the
turn's position, and the turn moves to the end of the line, so a busy connection cannot
stay ahead of a waiting one. A turn ends when its Worker says that nothing of the kind
waits, or when its link is no longer connected. A connection that may run no agent job (a
hosting one without the answer, or with a shared login) gets no agent turn.

Each Worker counts only its own jobs, so each is told its connection's running, held and
waiting jobs plus what is still free for it and not kept for another connection's turn,
never more than the total. Each Worker is also told the ids of its connection's jobs that
wait for a place, of both kinds, so that it does not show them as running. When the count
or those jobs change, the link sends `hello` again. With one connection and no limit the
count never changes, but the waiting jobs can.

Each Worker is also told the station's whole job limit and whether the station serves
more than one installation, so that its views can say that the places are shared and a
reader can count the station once. It is shared when the connections name more than one
`installation`: several Workers for one installation do not make it so. Nothing says
which other installations there are, how many, or anything about their jobs.

## Worker link

- One per connection. Connects to
  `wss://<worker>/installations/<installation>/hosts/connect` and sends `hello` with
  `"station": {"jobs": <n>, "providers": [...]}`, `"slots"`, `"verification": <places>`,
  `"alive": true`, `"waiting": true` (it takes notices of waiting jobs), for a
  hosting connection without the Worker's answer `"verifyOnly": true` and, while jobs
  wait on the station, their ids in `"waitingJobs"`; the counts are
  those of "Shared places" above. Every connection also sends
  `"whole": {"jobs": <n>, "shared": <boolean>}`: the station's job limit (0 without a
  provider) and whether its connections name more than one installation; several
  connections to one installation on different Workers leave `shared` `false`. `slots` gives the first provider `<n>` and the others
  0, so a Worker that does not read `station` sends no more than `<n>` jobs. When the
  connection may take no agent job there is no `station` and `slots` is `{}`.
- A `{"type": "station", "agentJobs": true}` message is the Worker's answer that a
  hosting connection may run agent jobs (see "Connections"). The link then sends `hello`
  again. Only `true` counts, the default and own connections ignore the message, and the
  answer is forgotten as soon as the link is no longer connected, so the first `hello`
  of every socket says `verifyOnly`.
- Sends a protocol ping every 25 s; any pong or message counts as life. After 75 s of
  silence it drops the socket.
- Sends the sign of life `{"type":"alive"}` when the Worker offers to take it (the same
  text, after `hello`) and then beside every ping. Without an offer on the connection,
  as from a Worker of an earlier version, it sends none. The Worker stops counting the
  host as connected 100 s after the last sign and closes the socket with 4002 when it
  notices; the link then reconnects as after any other close.
- Reconnects after 1 s, doubling up to 60 s; the wait resets after an open. These
  timers only notice a dead socket. Jobs continue through the Worker's push and its
  `hello` replay of unacked jobs (R4.56), never through a timer.
- A `401` on the upgrade, or close code 4001, means the key was revoked or replaced: the
  link stops, the status shows `key-refused`, and the log has `HOST_KEY_INVALID`. Other
  connections' links keep running.
  Running jobs still finish. gh-nibfin restarts the service with a new key.
- A job message is checked before any value is used: a UUID id, an `owner/name`
  repository, a positive Issue or a 40-hex commit (route only), or neither for
  `verify`, a known stage, and the
  Worker's patterns for `reason` and `provider`. Only a `verify` job may carry
  `verifyStage: {stage, target}`, with `stage` `test` or `e2e` and a 40-hex `target`.
  An invalid job is acked with `JOB_INVALID`.
- A `{"type": "waiting", "agent": <boolean>, "verification": <boolean>}` message says
  for which kinds of place a job waits in that Worker. It replaces the one before; a
  value counts only when it is `true`. A new connection starts with neither. A Worker of
  an earlier version sends none, and its jobs get no turn.
- With a runner, `hello` on the default and own connections also has
  `"runner": {"version"}`, with `"starts": true` when the runner writes start files and
  only one connection takes commands, and a `{"type": "command", id, command, value, mode}`
  message is written for the runner (see "Commands from MCP"). One with a valid id that
  is no known command is answered with the result `refused`, `COMMAND_INVALID`. Without
  a runner, and on a hosting connection, a command is logged and ignored.
- A `{"type": "stop", "id"}` message stops a job (see "Stopped jobs"). An id that is no
  UUID is logged and ignored.
- Worker calls (`token`, `done`, `POST /jobs`) retry any failure up to 3 times with
  k² s waits (the R4.37 model).

## Commands from MCP

The host's owner can upgrade the station, set its concurrent jobs, remove a provider or
make it serve another installation from MCP (R14.15, `src/worker/README.md`, "Host
commands"). nibfin-host runs none of these. A **runner** on the host does (gh-nibfin,
Linux only), and the two share the directory `commands/`, which no job container mounts.

**The runner declares itself** with `commands/runner.json`, `{"version": "<text>"}`, with
`"starts": true` when it writes start files (below), whose
version matches `^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`. **nibfin-host reads it only when
it starts** (R6.26), so the runner must write it before nibfin-host starts, or restart
nibfin-host after writing or changing it (for example as the last step of its install).
Until then the host declares no runner and every MCP tool answers `run_on_host`. An
invalid file is logged and counts as none. Only the default and own connections declare
the runner and take commands, never a hosting connection.

Any other value of `starts` counts as not declared and does not make the file invalid. It
too is read only when nibfin-host starts. nibfin-host **passes `starts` on only when
exactly one of its connections takes commands**, that is, the default connection has no
own connection beside it (hosting connections do not count): the runner works through the
requests of all connections in one line, and no Worker installation sees the commands of
another, so none could tell a waiting command from an unanswered one. The runner declares
and writes start files the same way in both cases, and nibfin-host reports every start
file in both cases.

**A request**, `commands/<id>.json`, is
`{"id", "command", "value", "mode", "connection"}`:

| `command` | `value` |
| --- | --- |
| `upgrade` | `null` |
| `jobs` | 1 to 64, or `"auto"` |
| `remove_provider` | the provider's name |
| `serve_installation` | the installation's id |

`mode` is `plan` (a preview) or `apply`. `connection` is for nibfin-host only (the
connection id, or `null` for the default one); the runner ignores it. nibfin-host writes
the file whole and only once for an id. Files with other names in `commands/`, such as
`*.tmp`, are not requests.

**Rules for the runner:**

- It writes `runner.json` and `<id>.result.json` atomically: a temp file, then a rename.
- It never deletes or rewrites `<id>.json`.
- It runs a request only when no `<id>.result.json` exists for it.

**The start file**, `commands/<id>.started.json`, is `{"started_at": "<time>"}`: an
ISO 8601 / RFC 3339 time with seconds, an optional fraction of up to 9 digits, and `Z` or
an offset. A runner that declares `starts`:

- writes it atomically, just before it runs a request that has no result;
- leaves one that already exists;
- runs the command also when the file cannot be written.

nibfin-host reports it to the Worker that sent the command, on the same events as a
result and apart from the results' delivery, so that a failing report holds none back.
It deletes the file once the Worker accepted the report or will not take it (`400`,
`401`, `403`, `404`), when it holds no valid time, when its request is gone, and with the
command's other files once the result is delivered. Because a reported file is deleted, a
runner that repeats an interrupted command may write it again; the Worker keeps the first
time. An older nibfin-host ignores the declaration and the file.

**The result**, `commands/<id>.result.json`, is a JSON object of at most 64 KiB:

- `state`, required: `done`, `refused`, `failed`, `auth_needed` or `login_needed`;
- `command`, optional: the command to run in a terminal;
- `output`, optional: the `gh nibfin --json` output;
- `code` and `message`, optional;
- never a credential.

**Delivery.** nibfin-host posts a result to the Worker that sent the command, with that
connection's host key, when it starts, when a link connects and when a file appears in
`commands/` (no timer, R1.15). Once the Worker accepted it, or no longer takes it
(`401`, `403`, `404`), nibfin-host deletes both files, the request first. After any
other failure it keeps them for the next of those events. A result without a request
was already delivered and is deleted. One that is not as above is posted as
`{"state": "failed", "code": "COMMAND_RESULT_INVALID"}`.
Where `commands/` cannot be watched (for example at the inotify watch limit), nibfin-host
logs it and runs as usual; a result then waits for the next start or link connection.

## Running a job

A job whose id is running or waiting is a replay and is ignored. `route`, `finish` and a
`verify` pass take no place and start at once (R5.70, R5.74). An agent job, and a
`verify` job with `verifyStage`, which runs one stage of the verification line, start
when they hold a place (see "Shared places"); "Verification stage jobs" says how a stage
differs. The paths below are the default connection's; a named connection of either
kind has them under `connections/<id>/`.

1. A container of the job (`nibfin-job-<id>`, or a named connection's name; see Job
   containers) that has started is re-attached: a running one is followed, an exited one
   gives its exit code. Then step 7. One that never started (`created` or
   `initialized`) is removed, and the job goes on with step 2.
2. `POST /jobs/{id}/token` gives the token and the App bot (R4.33, R4.60).
   `JOB_NOT_YOURS`, or `HOST_NOT_ALLOWED` for a host registered with a code, drops the
   job without an ack; `HOST_KEY_INVALID` stops the link;
   `APP_NOT_INSTALLED` acks the job with that code (the Worker's 24 h record shows it),
   and so does `REPO_NOT_SERVED`: the repository is no longer registered for this
   station, and the next event after it is registered again wakes the Issue;
   any other failure holds the job (below).
   An agent stage then reads `GET /jobs/{id}/proposal`, the Proposal of the project the
   repository belongs to (R14.10). `JOB_NOT_YOURS`, `HOST_NOT_ALLOWED` and
   `HOST_KEY_INVALID` do what they do for the token, and so does `REPO_NOT_SERVED`; any
   other failure holds the job,
   so that it never runs with another product authority. A Worker without the endpoint
   (`404 NOT_FOUND`) has no Proposals.
3. `jobs/<id>` is emptied (directories made writable, links never followed) and
   `out/` is created. A Proposal is written to `proposal/proposal.md`, outside the
   checkout, and the job log names its project and version.
4. Agent stages only: `git clone --depth 1` of the repository into `workspace`, with
   the token only in that Git child's environment (`gitAuthEnvironment`), no hooks and
   no credential helper. The stored URL has no credential. A failure is
   `STAGE_GIT_FAILED` with Git's error, token masked.
   A job that may run a project image (see "Project images") then reads
   `.nibfin/Containerfile` from this checkout and rejects an invalid one with
   `CONFIG_INVALID`, before any Podman call.
5. `podman pull` with 3 retries (R4.53, `STAGE_IMAGE_PULL_FAILED`); a tag is resolved
   to `repository@digest`. Agent stages then remove the project images built on
   another official digest, the official repository's other images, and prune dangling
   ones; a refusal is logged and kept. Two official images stay: the running host's, and
   the one `settings.json` names at that moment, so that an image an upgrade has just
   pulled is still there at the restart. A named image that is not here is not pulled.
   When the file cannot be read or is invalid, no official image is removed, nothing is
   pruned and the job log says why. With a Containerfile, the project image is then
   reused or built (`STAGE_IMAGE_BUILD_FAILED`).
6. The job socket opens, then `podman run --detach` starts the container (below). Setting
   up the container's user namespace can fail for a moment (R4.42), so a start whose
   Podman error names `ping_group_range`, `uid_map` or `gid_map` is tried again inside
   the job, up to 3 times, after 1, 4 and 9 seconds; the job log shows each failed try,
   its cause and the wait. Before a retry, the container the failed start left is
   removed without `--force`. When it turns out to have started, it is followed and no
   other is started; when Podman cannot tell, there is no further try. Any other failed
   start, and the last try's, is `HOST_CONTAINER_START_FAILED` with Podman's error.
   `podman logs --follow` streams into the job log and `podman wait` gives the exit code.
7. Exit 0 is the result `success`. Otherwise the host reads the cause code Core left in
   `out/result.json` (`job-result.ts`: a regular file, no symbolic link, at most 4 KiB,
   `{"code": …}` with a code of capitals, digits and `_`; anything else is no cause).
   `ISSUE_CLOSED` is the result and is no failure: nothing is reported. Exit 137 is
   `JOB_MEMORY_EXHAUSTED` when Podman recorded an OOM kill for the container or its state
   cannot be read (see "Memory"); another 137 is an ordinary failure. Otherwise the reported code is the result,
   with a message that points to the job log, and without one the result is
   `JOB_FAILED`; a failure in steps 3 to 6 keeps its own code (R1.14). When Core
   reported no cause, a `scope`, `shape`, `deliver`, `review` or `repair` job reads
   the Issue's state once before the report (`issue-check.ts`): on a closed Issue the
   job log keeps the cause, nothing is written to GitHub and the result is
   `ISSUE_CLOSED` (R4.64). A failed read is a failed report. For an Issue job, a failure is reported with
   `reportJobFailed` as the App bot: `pending` and one comment whose run is `job <id>`
   (R5.7, R4.59). A commit or `verify` job has no Issue to write to. An expiring token is renewed
   first; when the Worker then answers `APP_NOT_INSTALLED` or `REPO_NOT_SERVED`, the job
   is acked with the result it has and nothing is written. When that report fails, nibfin-host reads the Issue once more over REST with
   the same token (`isIssueDeleted`). If GitHub answers 410 and says the Issue was
   deleted, nothing can be reported there: nothing is written to GitHub, the job log
   keeps the failure and says that no `pending` could be added, and step 8 follows
   with the same result.
8. `POST /jobs/{id}/done {result}`; only after it succeeds are the container and
   `jobs/<id>` removed. A `done` refused with `JOB_NOT_YOURS` also removes them and
   drops the job.

Before its first Podman call a new job waits for the container removals of stops that
are under way, and for nothing else of a stopped job.

**Held jobs.** A job that cannot go on for a passing reason (no token, a failed report,
a failed `done`, Podman unable to follow the container) is held: it is not acked, so
the Worker keeps it as its subject's running job and no later job of the Issue
overtakes it (R4.25, R4.57), unless the Worker takes it back (see "Stopped jobs"). A
failed report holds the job, with the report's code,
unless GitHub confirms that the Issue is deleted (step 7). No response, a rate limit, a
5xx, a 403, a 404 (also GitHub's answer to a reader without access), a 301 (a
transferred Issue or a moved repository, not followed), a 410 that does not say the
Issue was deleted (such as disabled Issues) and an Issue that exists, open or closed,
confirm nothing. It shows as `held` with its code in `status.json`, plus a `reason`:
one line with the original cause (for a GitHub read, the call and GitHub's HTTP status
or GraphQL error type, with its message), the job token masked, and the next step. The
job log has the same. A job held for a token the Worker did not give, or because a
stopped job's container could not be removed, carries only the code; the job log or the
service log has the cause. It
continues on the next host event (a `hello`, a job message, another job leaving the
host), on its own replay, or after a restart. A held job keeps the result it already
has, so it is reported and acked without running again. It asks the Worker for a new
token before it writes a report, so a job taken back meanwhile is dropped
(`JOB_NOT_YOURS`) even before its stop arrives. No timer retries it.

## Verification stage jobs

A job with `verifyStage` runs the stage's `verify` command on the commit `target`. It
follows the steps above with these differences:

- Step 4: `git init`, then `git fetch --depth 1 --no-tags <url> <target>` and a detached
  checkout of it into `workspace`, with no hooks and no credential helper. Only the
  fetch has the token, in its environment, and no remote is stored. A failure is
  `STAGE_GIT_FAILED`.
- Step 5: a stage with a Containerfile at `target` runs in its project image. One that
  cannot be built fails the stage like any stage that could not start.
- Step 6: no job socket is opened, and the container gets no token (see "Job
  containers"). The command's output goes to the job log, and its exit code is the
  stage's result. Older images are not pruned.
- Step 7: instead of a report on an Issue, the host writes the commit status
  `Nibfin · verify` (`pending`) on `target` as the App bot:
  `<stage> run: job <id> passed` for exit 0, `… failed JOB_FAILED (exit <n>)` for
  another exit (`… failed JOB_MEMORY_EXHAUSTED (exit 137)` for a 137 Podman recorded as an OOM kill, or whose state cannot be read), and `… failed <code>` when steps 3 to 6 failed, as the stage could not
  start (R3.66). A write that fails holds the job like a failed report. The Worker then
  queues the pass that reads the result.

A stopped stage job writes nothing to GitHub.

## Stopped jobs

The Worker takes a job back from a host that was offline longer than the limit of the
job's repository (60 minutes unless it sets another) and runs it again under a new id
(R4.62, `src/worker/README.md`, "Offline hosts"). It tells the old host to stop the old
id after the host's next `hello`. It also stops a job that runs a verification stage
when a new merge interrupts it (R3.64, `src/worker/README.md`, "Stopped verification
stages"), at once if the host is connected. For either stop, nibfin-host, without
waiting for the old run:

1. marks the job stopped. From then on nibfin-host sends no GitHub request and relays
   no wake for it: a failure report or a relayed call under way is cut off, including
   its retries, and only a single request already sent may still take effect. The job
   is not held, reported or acked with its own result;
2. removes the job's container, running or not;
3. takes the job out of `status.json`, which frees its place;
4. removes `jobs/<id>`; a failure is logged. The job log stays.

A job that was still waiting for a place leaves the wait first and never starts; when
Podman has said that it has no container, it is acked at once.

The stop is acked with `POST /jobs/{id}/done {"result": "JOB_STOPPED"}`. A held job, and
an id the host does not know (such as a container left from before a restart), are
acked at once. While the job's run is still under way, such as in a `git clone`, a
`podman pull`, `podman logs` or `podman wait` that has not returned, the ack waits for
its end (a wait before a retry of a pull or a container start is one such place): the
run then starts nothing more, removes the container and directory once
more, and acks. A run that never ends keeps no place and delays no other job; the stop
comes again with each `hello`, and a restart of nibfin-host ends the run.

When the container cannot be removed, the cause is logged, the job stays listed (as
`held` with that code once no run is under way), and the stop is not acked: the removal
is tried again when the run ends and with the next `hello`. A failed ack is logged and
the job forgotten; the Worker sends the stop again.

A Worker of an earlier version sends no stop.

**Restart.** On start, nibfin-host finishes, from step 7, every exited container that
carries this host's own label or one of its named connections' (see Job containers),
each through that connection's Worker, and no other (the start-up sweep).
It also re-attaches every running one, of any kind of job and before any Worker has
answered, before the first `status.json` is written, so a
status read during the restart still lists the running jobs (a caller waiting for them
keeps waiting). The Worker's later replay of such a job is ignored as a replay. A
container that never started, such as one a failed start left, is not a finished job:
the sweep skips it, it takes no place for a waiting job, and the replayed job removes it
and starts again.

## Job containers

Each job container is created through the user's Podman socket with a fixed argument
list. It never gets the Podman socket, the host key, the host settings,
`--privileged` or `CONTAINER_HOST`.

- `--name nibfin-job-<id> --userns=keep-id:uid=1000,gid=1000`. A named connection's
  containers are named `nibfin-job-<scope>-<id>`, where `<scope>` is the first 16 hex
  digits of the SHA-256 of its `connection` label below. The host finds, follows and
  removes a job's container by this name, so a job id one Worker sends, also in a
  `stop`, never reaches another connection's container.
- **Start command.** Every job container, in the official image or a project one, gets
  `--entrypoint` with `/usr/bin/tini-static` in front of the image's own
  `/usr/lib/nibfin-guard/start`, which the unchanged copy of the image's loader, libraries
  and shell runs (`jobEntrypoint` in `official-layout.ts`). So PID 1 is
  [tini](https://github.com/krallin/tini), a small init program in the image; `start` and
  then the `nibfin` command run as its child. For `nibfin …`, `start` runs Core on the
  unchanged copy, so Core's own process loads no library a project image changed; any
  other command goes to `docker-entrypoint.sh`. Tini reaps orphaned processes: `nibfin`
  waits only for the processes it started itself, so as PID 1 it would leave every orphan
  as a zombie that counts against the process limit until the job ends. Tini forwards
  signals to the command and exits when it exits, with its code, or 128 plus the signal
  number. It comes from the image, not from Podman's `--init`, whose program a station may
  not have installed; it is statically linked and named by absolute path. The image's
  configured entrypoint stays `docker-entrypoint.sh`, which includes neither.
- Scope, shape, deliver, review and verification stage jobs of a repository with a
  `.nibfin/Containerfile` run in its project image (R7.20). The user, working directory
  and start command stay the official image's, whatever the file changed:
  `--user 1000:1000 --env HOME=/home/node --workdir <official WorkingDir>` and the
  entrypoint above. A job that built the image
  also gets the label `io.github.taco3064.nibfin.build-started=<time>`, so its usage
  counts the build, also after a restart (R5.101).
- The mount destinations are one constant (`official-layout.ts`), which the project
  image check compares too; a new mount must be added there.
- Labels `io.github.taco3064.nibfin.{repo,issue,sha,job,stage,provider,verify-stage,
  verify-target}`, as far as the job has the value, and one label that marks the host:

  | Host | Label | The one filter that selects its containers |
  | --- | --- | --- |
  | Without `instance` | `io.github.taco3064.nibfin.user=<user>` | `label=io.github.taco3064.nibfin.user=<user>` |
  | With `instance` | `io.github.taco3064.nibfin.instance=<user>.<instance>` | `label=io.github.taco3064.nibfin.instance=<user>.<instance>` |

  A named instance's containers have no `user` label, so a filter by `user` alone,
  as readers that know no instance use, never selects them. A named connection's
  containers carry neither label but
  `io.github.taco3064.nibfin.connection=<user>[.<instance>]/<id>`, so no filter of the
  host or of another connection selects them. A hosting connection's tool volume is the
  directory `connections/<id>/tools`, mounted `/nibfin/tools:z`, in place of
  `nibfin-tools`.
  An agent job of a hosting connection also mounts `nibfin-home-<provider>`, the login
  of the station's system user.
- Volumes: `jobs/<id>/out:/nibfin/out:Z` for every job; agent stages add
  `jobs/<id>/workspace:/workspace:Z`, `nibfin-home-<provider>:/nibfin/home` (the CLI's
  login, R6.12) and `nibfin-tools:/nibfin/tools`. With a Proposal they also add
  `jobs/<id>/proposal:/nibfin/proposal:ro,Z`, read-only.
- Every container, light ones included, gets `--cgroup-parent <cgroupSlice>` where the
  settings name a slice, so that one memory and CPU budget holds them all (R6.2), and
  `--pids-limit 4096` unless `containerLimits` is false. None has a memory or CPU limit
  of its own.
- A verification stage job has none of the volumes and environment above and below,
  except as listed here: the volumes `jobs/<id>/workspace:/workspace:Z` and
  `nibfin-tools:/nibfin/tools`, the environment `NIBFIN_WORKSPACE` and
  `NIBFIN_TOOL_CACHE`, and the command `nibfin verify-run --stage <stage>`. It has no
  `out` volume, job socket, token, bot, job message or Provider login (R3.69). Its
  slice and process limit are every container's, plus `--cgroup-conf cpu.weight=10` (the
  default is 100), so agent jobs get the CPU first (R5.95). With `containerLimits` false
  it has neither the limit nor the lower weight (R6.3).
- Environment, for every other job:
  - `NIBFIN_GITHUB_TOKEN`: the job's installation token;
  - `NIBFIN_GITHUB_BOT`: the App bot's login;
  - `NIBFIN_JOB`: the checked job message as JSON;
  - `NIBFIN_HOST_SOCKET=/nibfin/out/host.sock`;
  - `NIBFIN_RESULT_FILE=/nibfin/out/result.json`, where a failed command leaves its
    cause code (step 7).

  The first three are passed as `--env NAME`, with their values only in the
  podman-remote child's environment, which podman-remote reads on the client side, so
  no value is in an argument (R3.49). Finish and agent stages add
  `NIBFIN_NEXT_FILE=/nibfin/out/next.json`; agent stages add `NIBFIN_AGENT_HOME`,
  `NIBFIN_WORKSPACE`, `NIBFIN_TOOL_CACHE` and `NIBFIN_MEMORY_REQUIRED` (`jobMemory`),
  and with a Proposal `NIBFIN_PROPOSAL_FILE=/nibfin/proposal/proposal.md` and
  `NIBFIN_PROPOSAL_VERSION=<n>`.
- Command: `nibfin route --repo R (--issue N | --sha S)`, `nibfin verify --repo R`
  (the same mounts and environment as `route`), `nibfin run --stage finish
  --repo R --issue N`, or `nibfin run --stage S --repo R --issue N --provider P
  [--model M] [--reason X]`.

Core in the container reads this job input from its environment (`src/stages/README.md`,
Worker job).

## Memory

Core checks before an agent job's first run that the station has `NIBFIN_MEMORY_REQUIRED`
(`jobMemory`) available, else `STAGE_HOST_MEMORY_LOW` (R6.3).

When the budget's memory runs out the system ends a process, which need not end the
container. Core reads `oom_kill` in its container's own `/sys/fs/cgroup/memory.events`
when its command ends. A command that failed after such a kill reports
`JOB_MEMORY_EXHAUSTED` on its Issue, with the original error, and exits 137; one that
succeeded only logs it. nibfin-host reports an exit 137 as the same cause only when Podman recorded an OOM
kill for the container (`State.OOMKilled`, which covers any process of the container, so
also the `nibfin` command itself, whose 137 the init program passes on) or its state
cannot be read; a 137 without one, such as a `podman stop` past its grace period, is an
ordinary failure (Core's cause or `JOB_FAILED`). `podman stop` sends `SIGTERM` to
PID 1, which forwards it to the `nibfin` command; `nibfin run` has no handler for it
and ends at once with 143, also an ordinary failure. The memory cause is reported as
follows: `pending` on the Issue, or for a verification stage the commit status, whose
`request` says the same (R6.35, R3.66). An `ISSUE_CLOSED` cause stands even with exit
137. The remedy for running out of memory is fewer concurrent jobs (`--jobs`) or a larger
budget (`--memory`) with `gh nibfin station add`. A kill inside an image build or its
check fails the build
(`STAGE_IMAGE_BUILD_FAILED`).

## Project images

A repository may add what its jobs need in `.nibfin/Containerfile` (R7.18–R7.22). The
host reads it from the commit of the job's checkout, as a Git blob. Without the file
the official image is used. route, finish, repair, the verification pass and login
always use the official image.

**The file** is UTF-8, at most 64 KiB, and starts with `FROM nibfin`. After it only
`RUN` without flags, `USER`, `ARG`, `LABEL` (no key under
`io.github.taco3064.nibfin`) and `ENV` for `JAVA_HOME`, `RUSTUP_HOME`, `CARGO_HOME`,
`GOPATH` and `PATH=$PATH:<directories>` are allowed. Heredocs and parser directives are
refused. An invalid file is `CONFIG_INVALID` (R7.2).

**Name and cache.** The image is
`localhost/nibfin-project-<scope>:<tag>`: `<scope>` is a digest of the host's label,
which the default and own connections share, or of a hosting connection's label,
`<tag>` of the repository, the official digest and the Containerfile's blob sha. Its labels `project-repo`, `project-base` and
`project-containerfile` record the three. It is reused while they match; a successful
build removes the repository's older project image, and keeps it with a log line when
Podman refuses.

**Build.** `podman build --from <official repository@digest> --pull=never` with an empty
context. It has no memory, CPU or process limit of its own. Where the settings name a
slice it runs with `--cgroup-parent <cgroupPath>/nibfin-build-<job name>`, a leaf cgroup of
its own below the slice. Builds go through Podman's API, which gives the OCI runtime no
systemd-cgroup flag, so the value is a cgroupfs path: a `slice:prefix:name` value would
land at the cgroup root, which a rootless user cannot write. A verification stage's build gets the lowest `--cpu-shares` unless
`containerLimits` is false (R5.95). A hosting connection builds with
`--no-cache --layers=false` (R5.100); the default and own connections keep the layer
cache.

**Failure (R7.22).** The comment starts `Building the image of .nibfin/Containerfile
(blob <sha>) failed at step <step>: <cause>`, where the step is `preparation`,
`holder`, `build`, `comparison`, `image-check` or `naming` (the one running at
a timeout too). The last 50 lines (at most 8,000 characters) of that step's own output
follow; the job log keeps all output.

**Keeping the slice.** A build that finds no active slice would create its cgroup
outside the budget. So from before the build until after the check, a container of the
official image without network or mounts sleeps in the slice
(`nibfin-slice-<id>`, or a named connection's name). It is removed by name before it
starts and when the build ends, and ends by itself after 30 minutes. When it cannot
start, the build fails.

**One build at a time.** A host builds one image at a time, in arrival order. Jobs that
need the same image wait for one build. The 30-minute limit starts when a job's own
build starts. Only the job that runs a build has it counted in its time; waiting for a
build counts for no job (R5.101). A stop does not cut off a build, as other jobs may be
waiting for it. After a failure or timeout the host removes the containers Podman does
not manage itself that appeared since the build started.

**Check (R7.21).** The built image must keep the official entrypoint, working directory
and environment, apart from the allowed variables (`PATH` only appended to). Then a
container of the official image, with both images mounted read-only and no network,
runs `nibfin image-check`, which executes nothing of the project image. It runs in the
slice too. It requires:

- Core, the Claude CLI, rulesync, `node`, the entrypoint script, the init program and the
  `#!` interpreters of these to be identical in content, type, mode and owner, and so
  their ancestors;
- the protection of the Claude login to be identical too: `/usr/lib/nibfin-guard`
  with its unchanged copy of the loader and libraries, `/var/lib/nibfin-guard`, the
  whole folder `/etc/claude-code`, `/usr/bin/bwrap`, `/etc/nsswitch.conf`, and no
  `/etc/ld.so.preload`. So a `RUN` step that upgrades `bubblewrap` or edits
  `/etc/nsswitch.conf` (some packages do when installed) fails the build, and the
  message names the file. Upgraded system libraries and links in the image are allowed:
  Core, Claude Code and the guard use the unchanged copy, and Claude Code follows no
  link;
- `nibfin`, `node`, `claude`, `rulesync` and `docker-entrypoint.sh` to be
  found on the image's `PATH` as the official files;
- every official `PATH` directory, mount destination and the working directory, with
  their ancestors, to have the official type, mode, owner and link target, or to be
  absent as officially. Their listings are not compared, and appended `PATH`
  directories may be anything.

One thing may be there that the official image lacks: an empty regular file at
`/etc/hosts`, `/etc/hostname`, `/etc/resolv.conf` or `/run/.containerenv`, owned as its
official directory is, with no setuid, setgid or sticky bit and not writable by group
or others. Older Podman versions (4.9.3 and 5.4.2 among them) mount these files during a
`RUN` and leave such empty mount targets in its layer, with a mode the OCI runtime
chooses. Every job container mounts its own files over them.

**Failure (R7.22).** A build that fails, times out or differs is
`STAGE_IMAGE_BUILD_FAILED`, with the last 50 lines of the output (at most 8,000
characters). On an Issue the repair stage advises a person and retries nothing;
removing `pending` builds again. `nibfin host log <job id>` shows the build output and
which images the job used.

## Job socket

`jobs/<id>/out/host.sock` is an HTTP server on a Unix socket file, never a port. It is
open while the job's container runs.

| Request | Answer |
| --- | --- |
| `POST /token` | This job's `POST /jobs/{id}/token` answer, passed through: `{token, expires_at, bot}` |
| `POST /jobs` `{repo, issue, stage, reason?, assignee?, title?}` or `{repo, stage: "verify", verifyStage?}`, at most 4 KiB | Relayed to the Worker's `POST /jobs`; its status and body |
| `POST /limit` `{minutes}` | Relayed to the Worker's `POST /jobs/{id}/limit` for this job; its status and body. Only for a verification pass, else `403 HOST_LIMIT_OUT_OF_SCOPE` |
| Anything else | `404 NOT_FOUND` |

`POST /jobs` takes any stage for the job's own repository (compared without case),
whose Issues the job's token already writes, and only `route` without a `reason` for
another repository, which wakes an Issue Core blocks there (Core's after-stage
continuation, R4.32). A `verify` wake names only the job's own repository. A `title`, the Issue's title that
`/live` shows, is relayed only with an Issue wake of the job's own repository, and only
when it is a string that is not blank and at most 256 characters; any other is left out
and never refuses the wake. Other unknown fields are dropped. Anything else is `403 HOST_WAKE_OUT_OF_SCOPE` and is not
forwarded. A malformed body is `400 BODY_INVALID`, a larger one `413 BODY_TOO_LARGE`,
and a Worker that cannot be reached `502 HOST_WORKER_UNREACHABLE`. Each request is
logged in the job log as `{code, path, status}`, never with its body.

## Status feed

`status.json` is rewritten on every change through a temporary file and a rename:

```json
{
  "name": "desk",
  "user": 123,
  "worker": { "state": "connecting | connected | key-refused", "since": "…" },
  "connections": [
    { "id": "acme", "slotLimit": 1, "worker": { "state": "connected", "since": "…" } }
  ],
  "shared": { "total": 4, "busy": 1 },
  "providers": { "claude": { "busy": 1 }, "scripted": { "busy": 0 } },
  "slots": { "claude": { "total": 4, "busy": 1 }, "scripted": { "total": 4, "busy": 0 } },
  "verification": { "total": 1, "busy": 0 },
  "jobs": [
    { "id": "…", "repo": "o/r", "issue": 7, "stage": "deliver", "provider": "claude",
      "state": "running | held | waiting", "code": "…", "reason": "…", "startedAt": "…", "log": "…/logs/<id>.log" }
  ],
  "updatedAt": "…"
}
```

A connection's `code` is `HOST_LOGIN_SHARED` while its agent jobs are refused (see
"Connections") and absent otherwise. A job's `code` and `reason` are present only for a
held job; `reason` is absent when the hold
has only a code. `shared` is the station's concurrent jobs and how many are busy, and
`providers` how many of those each provider has: agent jobs, running or held. `slots`
gives every provider the shared total with its own busy count; it is replaced by
`shared` and `providers` and goes with the old settings form (R5.105). Verification
stage jobs, which also carry `verifyStage`, count as busy verification places. The Worker's queue
and its 24 h records stay a Worker read (`GET /status`).

`worker` is the default connection's link and is absent when there is none.
`connections` lists the named connections and is absent when there are none; their jobs
carry `connection`. The counts and `jobs` cover every connection. A
`waiting` job holds no place and is not counted as busy; its `startedAt` is when it
arrived.

## Usage records

When an agent or verification job's outcome is first known (its container exited, steps
3 to 6 failed, or a stop removed its container), and before its report and `done`,
nibfin-host appends one line to `usage.jsonl` (R5.101):

```json
{"connection":"acme","job":"…","kind":"agent | verification","startedAt":"…","endedAt":"…"}
```

`connection` names a hosting connection and is absent for the default and own
connections, whose jobs are the station owner's. A hosting connection's agent jobs and
verification stages are both recorded with its id and their `kind`. The times are the container's where it
has them, so a restart does not move them. A record holds no repository, command, output
or credential, and light jobs have none. Lines are never pruned. A line that cannot be
written is logged and the job goes on.

`nibfin host status --usage` prints
`{"connections":[{"id"?, "jobs":[{job, kind, startedAt, endedAt}]}]}`. A job recorded
twice, as when it was finished again after a restart, counts once, with its last line.

## Job logs

`logs/<id>.log` (a named connection's: `connections/<id>/logs/`) holds the host's own step lines, the error output of its Git and
Podman children, then the container's output (R1.14). Every write masks the job's
token (R3.49). Logs older than 7 days are removed when a job starts.

## Quadlet requirements (gh-nibfin)

- `UserNS=keep-id:uid=1000,gid=1000` and `SecurityLabelDisable=true`.
- The user's `podman.socket` (`%t/podman/podman.sock`) mounted, with `CONTAINER_HOST`
  pointing at it.
- `NIBFIN_HOST_DIR` mounted at the same absolute path, and set.
- `Exec=nibfin host run`.
- One instance per GitHub user id and `instance`, each with its own `NIBFIN_HOST_DIR`
  (R5.75, R8.30). A host without `instance` counts as one instance.
- On Linux, a systemd user slice with `MemoryMax`, `MemorySwapMax=0`, a CPU weight below
  the user's programs and the cpu, memory and pids controllers delegated, shared by all
  stations of the user (R6.2), and `cgroupSlice` and `cgroupPath` in `settings.json`.
