# `src/stages`

Implements the delivery stages that move an Issue from Shape to a merged pull request.
Owned by #671, #672 and #673. #671 adds the Shape stage and the harness the other
stages reuse; #672 adds the Deliver stage; #673 adds the review stage, which reviews,
merges, follows CD and closes the Issue. Every stage runs as a job the Nibfin Worker
sends to a host (see `src/route`); #674 adds `pending`, `progressed` and the memory
check. #686 returns an Issue to the Shape stage when the Deliver Writer finds the
approved Shape wrong (see Shape reported wrong).

## Job context

`nibfin run --stage <stage> --repo <owner>/<repo> --issue <n> --provider <p>
[--model <model>] [--reason <reason>]` runs one stage for one Issue. nibfin-host starts
it in a job container (`src/host/README.md`) with the rest of the context in the
environment. `readJobContext(args, env)` reads and checks the options and the stage
inputs, `attachJobRoute` the job; a missing or invalid field is `STAGE_INPUT_INVALID`
naming the field, never its value.

| Input                    | Meaning                                                     |
| ------------------------ | ----------------------------------------------------------- |
| `--repo`                 | The repository, `<owner>/<repo>`                            |
| `--issue`                | The Issue number                                            |
| `--provider`             | `claude`, from nibfin-host's settings, which may |
|                          | also give `scripted`, the e2e test provider (see Scripted   |
|                          | provider)                                                   |
| `--model`                | Optional: the host's own model, for every role of the job   |
|                          | (see Models in Harness)                                     |
| `--reason`               | Deliver only: `ci-failure`, `review`, `cd-failure` or       |
|                          | `conflict`                                                  |
| `NIBFIN_JOB`             | The job the Worker sent (see Worker job)                    |
| `NIBFIN_GITHUB_BOT`      | The Nibfin App bot, `<slug>[bot]` (see Worker job)          |
| `NIBFIN_HOST_SOCKET`     | The job socket (absolute): `POST /token` and `POST /jobs`   |
| `NIBFIN_GITHUB_TOKEN`    | The job's installation token, renewed through the job       |
|                          | socket                                                      |
| `NIBFIN_AGENT_HOME`      | The agent CLI's config home on the login volume (absolute)  |
| `NIBFIN_WORKSPACE`       | A checkout of the base branch by name, without persisted    |
|                          | credentials                                                 |
| `NIBFIN_TOOL_CACHE`      | The cache for settings tools, outside the workspace;        |
|                          | the agent's run gets `PLAYWRIGHT_BROWSERS_PATH` set to its  |
|                          | `ms-playwright` directory (#716)                            |
| `NIBFIN_NEXT_FILE`       | Optional: where the stage writes its next action (absolute, |
|                          | outside the workspace); read by the same `nibfin run` after |
|                          | the stage                                                   |
| `NIBFIN_MEMORY_REQUIRED` | Optional: memory the station must have available before the |
|                          | first agent run (`2g`, Podman units), the station's         |
|                          | estimate for one job; unset means no check                  |
| `NIBFIN_PROPOSAL_FILE`   | Optional: the Proposal of the repository's project          |
|                          | (absolute, outside the workspace); see Product authority    |
| `NIBFIN_PROPOSAL_VERSION` | Its version; set exactly when the file is                  |

The provider never comes from Issue text or the repository. The token is used only
for the GitHub client and Core's own Git remote calls, and is never printed or passed
to an agent, whose environment, arguments and prompt are the allowlist in
`src/agent`. The agent runs as the same uid in the same container and could read
Core's process environment; that is accepted as equal to a local agent using its
user's own credentials. Unknown stages and malformed options print the usage and
exit 1. Any other failure prints its code and message, sets `pending` (see Pending)
or reports that it could not, and exits 1, so a non-zero exit means a person must act,
except for `ISSUE_CLOSED` (below). A failed `run`, `route` or `verify` also writes its
cause code to `NIBFIN_RESULT_FILE`, when set, as `{"code": …}` for nibfin-host
(`reportCause` in `src/cli`; a `--sha` run writes its first failure's code). A failed
write of that file is only logged.

### An Issue closed during a Job

When someone else closes the Job's Issue while the Job runs, Core writes nothing more
to it (R4.64). `run` and `route --issue` wrap the client in `guardIssue`
(`src/github`) once they know the Issue: every write, a re-send included, first reads
the Issue's state, and a stage that would end quietly on a closed Issue after its own
re-read asks the guard too. The Job then prints `nibfin: ISSUE_CLOSED: …`, after the
error this replaced when there was one (a blocked reason, a failed run or write), adds
no `pending`, does not route, and exits 1. When every write was done before the close,
the Job keeps its result. The Job's own close of the Issue ends the guard, and a Job
that starts on a closed Issue has none. The Scope stage's writes to other Issues are
not refused.

### Product authority

With `NIBFIN_PROPOSAL_FILE`, the repository belongs to a project in the Nibfin Worker and
that file is the Job's product authority (R14.10, R8.22). Every role of every agent stage
gets one "Product authority" section that names the file and its version and says that it
overrides any authority the repository's agent instructions or files name. It takes the
place of what Review (the file on the base branch) and Repair (`CLAUDE.md` or
`AGENTS.md`) say otherwise. Without it, a repository keeps the authority it designates
and the prompts are unchanged.

### Worker job

The job is read from Core's own environment before any agent runs (`readJobRoute`,
`src/stages/job-route.ts`):

| Variable             | Use                                                         |
| -------------------- | ----------------------------------------------------------- |
| `NIBFIN_JOB`         | The job the Worker sent, checked again with the host's      |
|                      | `parseJob`; `--repo` (without case), `--issue` or `--sha`   |
|                      | and the stage must be the job's                             |
| `NIBFIN_GITHUB_BOT`  | The Nibfin App bot, `<slug>[bot]`; must be the bot the      |
|                      | token answer names                                          |
| `NIBFIN_HOST_SOCKET` | The job socket (absolute): `POST /token` and `POST /jobs`   |

A missing or malformed variable is `STAGE_INPUT_INVALID` naming the variable, never
its value, before any GitHub call. Core:

- asks the socket for the job's installation token once (`POST /token`, `{token,
  expires_at, bot}`) and asks again when less than ten minutes remain, on demand
  before a GitHub request or a Git remote command, never on a timer (Proposal R4.33,
  R1.15). Every token held, `NIBFIN_GITHUB_TOKEN` included, is masked in Core's
  output. A refused socket call keeps the host's or the Worker's code (R1.14);
- writes as the bot from the token answer (R4.34, R4.60), never reading `GET /user`.
  It reads `GET /apps/{slug}` once: for an App owned by a user account, that owner's
  earlier marked comments also count as Nibfin's (R4.61; see `src/github`);
- names `job <id>` as the run in `pending` and cause comments (R4.59);
- sends the next stage and every wake to the Worker (`POST /jobs`, R4.32; see
  `src/route`);
- asks for consent when the job starts (R4.26): a first Assignee who does not own the
  Issue's repository, has no Nibfin `consent-<id>` comment and was assigned by someone
  else gets `pause` and that one comment, and the job exits 0 without running the
  stage. Assigning oneself, and an Issue the Scope stage split from a `request`
  assigned to the same person, start at once (see `src/route`).

A failure Core cannot report, such as a crash, is reported by nibfin-host with
`job <id>` (R5.7).

## Pending

`requestPerson(client, issue, error, run)` asks a person to act: it upserts the
marked `pending` Issue comment (the code and message, the run as `job <id>`, the note "this
looks temporary (network, GitHub or a single agent run); removing the label retries
it" for `GITHUB_READ_FAILED`, `GITHUB_WRITE_UNCONFIRMED`, `STAGE_GIT_FAILED`,
`TOOL_INSTALL_FAILED`, `AGENT_RUN_FAILED`, `STAGE_RESULT_INVALID` and
`GITHUB_RATE_LIMITED`, for `AGENT_USAGE_LIMIT` the note that the provider's usage limit was reached, when it
resets (or that the CLI did not report it) and to remove `pending` after that time,
for `CONFIG_SKILL_PATH_INVALID` the next step to fix or remove the
`.nibfin/settings.json` skill entry the message names on the default branch and then
remove `pending`, and "Remove the `pending` label to continue") and adds `pending`,
confirmed by the read-back labels. When GitHub rejects that comment
(`GITHUB_WRITE_REJECTED`, e.g. a message listing thousands of paths), it writes it once
more as the same body with only the fenced message block replaced by "The full message is
in the run log.", then adds `pending` as usual; no size limit applies. The full message
always goes to the Job log. `nibfin run` and `nibfin route` call it on every failure once
the Issue is known, whatever the code. The no-progress stop (`STAGE_NO_PROGRESS`, see
`src/route`) takes the same path. An Issue closed during the Job gets no `pending`
(see "An Issue closed during a Job"). The stage-specific comments stay as they are. A Shape
or Deliver run that fails while `pause` or `pending` stands reports through the same
path; with `pending` already there, Core's in-Job report still writes the cause comment,
and a host report (below) adds nothing. While `pending` is present the Issue derives
`ineligible (pending)` and no stage is dispatched; the repair stage (below) runs in the
route job, and removing `pending` resumes from GitHub state. `requestPerson(..., stage)`
and `askPerson(..., stage)` add the header line ``- Stage: `repair` `` after `- Run:`
when the repair stage itself failed; without `stage` the body is unchanged.

Both comments that can explain a stop, the `pending` comment and the Scope stage's
`scope-request` person comment, are written by `upsertCauseComment`: right after the
marker it writes a hidden stop line, `<!-- nibfin:stop at=<ISO 8601 UTC> -->`, with
the time of that write. Every write for a new stop therefore changes the body and its
`updated_at`, even when the visible text is the same as before (an unchanged body is
not written again). Scope's comment after a failed write also carries the stop's facts
in that line (`code=`, `run=`, `temporary=true`, `reset=`, URI-encoded), the same
ones its embedded `pendingBody` shows (`pendingCauseOf`). One call writes one stop
line, also when GitHub rejects the body with the message and it is written again
without it.

A Job that fails before Core can report (checkout, image pull, container start or clean
up) is reported by nibfin-host with `reportJobFailed`. A cause the host knows, such as
`STAGE_IMAGE_PULL_FAILED`, is kept. Without one, except for a `repair` Job, it reads
the Nibfin account's rate limit first (`readExhaustedLimit`) and calls
`askPersonOnce(client, issue, cause, run, stage)` with
`new RateLimitedJobError(stage, limit)` while the REST or GraphQL limit is exhausted,
else `new JobFailedError(stage)`. A `repair` Job gets `new JobFailedError(stage)`:
its cause names the repair stage, which never starts the repair stage again (R4.50), so
`GITHUB_RATE_LIMITED` would gain nothing there. `askPersonOnce` reads the labels first
and writes at most once per stop:

1. For any Job but `repair`, an Issue that already has `pending` is left as it is: a
   stop stands and its comment (cause, repair record digest) stays. A `repair` Job goes
   on only while Nibfin's repair record covers the current cause comment
   (`recordApplies`) as `repairing` with action `agent`, so the repair has not done
   its step; otherwise nothing is written and the repair's result stands. Under an
   `amend` record the Issue change is already applied and read back, and the route
   resumes the record to remove `pending`.
2. When the current cause comment (`currentCause`, see Reader rule) names this run
   (`readCause`), Core already wrote this stop's cause and only the label write
   failed: only `pending` is added. A `pending` comment names its run on `- Run:`;
   a `scope-request` comment names it only after a failed write, in its stop line, so
   Scope's own cause of that run is kept. After a plain Scope person comment, which
   names no run, rule 3 writes the generic cause.
3. Otherwise `requestPerson` with that cause (for `JOB_FAILED`: "The `<stage>` Job
   failed before Nibfin could report a cause …; see the run log."), naming
   ``- Stage: `repair` `` for a `repair` Job, so that stop ends at once (R4.50).

`JOB_FAILED` is not temporary: the repair stage hands it to the repair agent.

`GITHUB_RATE_LIMITED` (`RateLimitedJobError`) is temporary: the comment carries the
temporary note, so the repair stage removes `pending` and dispatches the stage again
(R4.42) without a person. Its message names the resource (`core` or `graphql`) and its
reset ("… was exhausted; it resets at `<ISO 8601 UTC>`"). A repeated stop with this code
on the same Issue is rerun until 3 reruns are used (R4.42); the next one gets options or
a follow-up advice (R4.47). A Core-side rate-limit failure keeps its own `GITHUB_READ_FAILED` or
`GITHUB_WRITE_UNCONFIRMED` code and is temporary already. Registry throttling of the
image pull and secondary rate limits are not shown by `GET /rate_limit` and stay
`JOB_FAILED`. `readRepairInput` reads the reader rule's inputs for both the repair
stage and `askPersonOnce`.

## Repair stage

**Parsed by gh-nibfin and the Nibfin Worker.** The record and decision formats and the
reader rule below are a contract (`repair-format.ts`, which Core uses through
`repair-record.ts`); change them only together with gh-nibfin, and update the Worker's
exclusion flow (`../worker/exclusion.ts`, a reader and decision writer) with them.

The deterministic part of the repair stage (#777, Proposal R4.40–R4.52). It runs
inside `nibfin route --issue` (no agent, R5.70–R5.71) when the Issue derives
`ineligible (pending)` (so never for a closed, unscoped or paused Issue) and nothing
else is routed. What the code cannot decide goes to the read-only repair agent in a
`repair` stage Job (#778, see Repair agent below). Applying a chosen option and the
`labeled:pending` wake are separate work; until that wake exists, any other routed
wake of the Issue reaches the stage.

### Reading the cause comment

`readCause({ key, body })` (in `cause-format.ts`, the module the Nibfin Worker shares
for reading this comment) reads the comment that explains the stop, `body` as stored
(marker line included). For a `pending` comment it is `readPendingCause(body)`,
which reads only Core's own lines: the header before the first ` ```text ` line and the trailer after
the last ` ``` ` line (the whole body without a fence). It gives `code` (the
first ``- Code: `X` ``; `none` is no code), `run` (the `- Run:` URL),
`temporary` (the trailer has the temporary sentence, `temporarySentence`, which only
`pendingBody` writes), `reset` (``it resets at
`<reset>` `` in the usage-limit note) and `fromRepair` (``- Stage: `repair` ``).
Text inside the fenced failure message never counts; the stop line matches none of
these lines.

A `scope-request` comment also holds the Scope agent's reason and the request's Issue
titles, unfenced. Only its first two lines count: line 1 must be exactly the
`scope-request` marker and line 2 a stop line, whose `code`, `run`, `temporary` and
`reset` it returns. Core writes line 2 before any agent or request text, so nothing
from line 3 on (a forged `- Code:`, temporary sentence, `- Stage:`, `- Run:`, fence
or stop line) is read. Without such a line (a comment written before the stop line
existed) the comment has no code. A Scope comment never has `fromRepair`.

### What decides (`readRepairNeed`, `runRepair`)

`readRepairNeed` reads Nibfin's marked `pending` and `scope-request` comments (each
id from the Issue record, then `GET …/issues/comments/{id}` for `body` and
`updated_at`), the latest `unlabeled` event for `pending`, and Nibfin's marked
`repair` comment (`readRepairInput`). The **current** cause comment is the one
`currentCause` picks (see Reader rule). Only Core's lines decide (`readCause`): for a
`scope-request` comment only its stop line, the line right after the marker. Then:

- the current comment has ``- Stage: `repair` `` (the stage failed for this stop,
  R4.50) → nothing;
- the record applies (see Reader rule) and is `repairing` → **resume**; applies with
  any other status → nothing;
- otherwise → **new**.

A new stop is decided in this order:

1. no current comment → `not classified`, advice that says there is no comment to read
   and to remove `pending` (or run `gh nibfin resume`) to let Nibfin go on;
2. no code → the repair agent;
3. `CONFIG_INVALID` (an invalid `.nibfin/settings.json` or `.nibfin/Containerfile`,
   whichever the diagnosis names) → advice, category `F, operation or manual action`
   (R4.40, R4.46): fix the named file on the default branch as Core's diagnosis says,
   then remove `pending` with `gh nibfin resume`. The route reaches the stage despite
   the invalid file for this code only. While the settings file stays invalid every
   agent Job of the repository is refused (R7.2, `prepareStageJob` reads it first), the
   repair Job included, so the agent could never run. It comes before any `handled`
   check: a second stop gets the same advice (R4.47), and `handled` does not change.
   `CONFIG_SKILL_PATH_INVALID` stays with the agent (it is thrown per role, and the
   repair Job resolves only `repair` and `scope`), and so do `AGENT_CONFIG_INVALID`
   (the host's CLI settings, not `.nibfin/settings.json`) and
   `AGENT_CONFIG_GENERATION_FAILED` (the code does not say whether the repository, the
   tool or the host failed);
   Then `STAGE_IMAGE_BUILD_FAILED` (nibfin-host could not build the project image,
   R7.22) → advice in the same category with the same quote, also before any `handled`
   check: a person fixes the cause and removes `pending`; nothing is retried.
   `AGENT_LOGIN_PROTECTION_FAILED` (the station could not start the protection of the
   Claude login, so the job stopped; R6.42) gets the same, with advice to update the
   station or run the Issue on another one.
   The MCP tool `exclusion` reads these same three codes (`cause-format.ts`) and names
   fixing the cause as the next step of such a stop that no record covers;
4. a second `AGENT_USAGE_LIMIT` stop (the code is in the record's `handled` list) →
   advice: the second stop for that code (R4.47). The usage limit never reaches the
   agent (R4.43);
5. `AGENT_USAGE_LIMIT` → when the reset is ISO 8601 UTC (`YYYY-MM-DDThh:mm:ss[.s]Z`)
   and reset + 1 minute is at most `jobLimitMinutes` (330) after the Job's process
   started: `wait`, category `external temporary problem (provider usage limit)`;
   otherwise advice with the reset as reported, or that none was reported (R4.43,
   R4.46). A reset that is not an exact time gets advice;
6. the temporary sentence, for a code with fewer than 3 (`maxAutomaticReruns`, the
   count of R4.37) entries in `handled` → `retry`, category `external temporary
   problem` (R4.42). The failed step of such a stop is Nibfin's own stage Job, so the
   dispatch reruns it; the record says "automatic rerun N of 3";
7. anything else (a temporary code that used its reruns, a second stop for another
   handled code, R4.47, or a code no rule decides) → the repair agent (see Repair
   agent).

Writes: W1 upserts the record; when it replaces an `options` record, `keepChoice`
first stores a decision on it that is not stored yet as `chosen` (see Chosen option
under Shape stage), so a stop between the removal of `pending` and the next Shape run
does not lose the choice. `advice` ends there (`pending` stays). `retry` then
removes `pending` (W2, confirmed by the read-back labels, else
`GITHUB_WRITE_UNCONFIRMED`). `wait` sleeps until reset + 1 minute, drops the read
cache, and continues to W2 only while the Issue still derives `ineligible (pending)`
and `readRepairNeed` still says resume for the same `pending` digest; a person
removing `pending`, `pause`, closing, or a new stop ends it without a write. Resume
skips W1 and goes to the step its action names (a wait sleeps for the time left;
`agent`, `amend` and `rerun` are under Repair agent).
After W2 the route reads the Issue again and dispatches what it calls for once.
Every write is idempotent (R4.35): a crash after W1 resumes, a crash after W2 is an
Issue without `pending`. The wait holds the route job, so the Worker starts no other
job for the Issue; it is not a timer for dispatch (R1.15). `jobLimitMinutes` bounds
it: a reset further away becomes advice instead of a job held open.

A failure inside `runRepair` goes through `askPerson(..., "repair")`: the `pending`
comment gets ``- Stage: `repair` ``, `pending` stays, and the stage does not start
again for that stop (R4.50).

### Repair record

Nibfin's marked comment `<!-- nibfin:repair -->` (one per Issue, updated in place).
Its next line is the state line:

```text
<!-- nibfin:repair-state for=<digest> status=<status> action=<action> handled=<CODES>[ reset=<ISO>] -->
```

- `for`: `pendingDigest(body)`, the first 16 hex characters of the SHA-256 of the
  exact body of the cause comment the record covers (UTF-8, as the API's `body`,
  marker and stop lines included). Without a current comment it is the digest of `""`.
- `status`: `repairing`, `needs-person`, or `waiting-for-choice` (the repair agent's
  options).
- `action`: `retry`, `wait` (with `reset`), `advice`, and for the repair agent (#778)
  `agent` (dispatched, working), `rerun` (failed CI jobs or CD runs re-run), `amend` (the Issue
  was changed and read back, and `pending` is being removed) and `options`.
  **Contract change:** `agent`, `rerun`, `amend` and `options` are new to gh-nibfin;
  a reader that rejects an unknown action shows `needs-person` until it accepts them.
- `handled`: comma-separated codes, one entry per automatic step on this Issue, in
  order, carried over from the previous record (possibly empty). A code may repeat; its
  count of automatic steps is its number of entries (`automaticSteps`). A stop without a
  code is `NONE`.

No value contains `--`. Then the visible lines (R4.49): `- Category:`, `- Reason:`
(one line), `- Evidence:` (the code, a link to the cause comment named by its key,
such as ``the `scope-request` comment``, and its run; the repair agent's evidence
follows as nested items), `- Done:` and `- Advice:`, then the
repair agent's options or follow-up steps. Only the `CONFIG_INVALID`,
`STAGE_IMAGE_BUILD_FAILED` and `AGENT_LOGIN_PROTECTION_FAILED` advice quote a
failure message: the lines inside the fence of the current `pending` comment
(`readPendingMessage`), after the visible lines, in a `text` fence longer than any
run of backticks in it, so it cannot close the fence or add record lines. A
`scope-request` comment's text is never quoted; without a fence (the run-log form, or
a `scope-request` comment) the details point to the run linked from the cause comment.
`formatRepairRecord(state, text)` writes it and `parseRepairRecord(body)` reads the
state; a missing or unparseable state line, or `wait` without `reset`, is no record.

The options of an `options` record are `formatOptions(options)`: a `### Options`
heading, then per option a line `N. **<title>**[ (recommended)]` and its consequence
and `Issue change: <text>`, both indented by three spaces. `parseOptions(body)` reads
them back as `{ number, text }`: an option starts at a line matching `N. **` and runs
to the next such line, a `### ` line or the end, so a number inside the indented text
never starts one. `recordReason(body)` gives the `- Reason:` line.

### Repair agent

A stop the decision order hands to the agent (#778, R4.40) is planned before any
record is written: `runRepair` calls the route's `planDispatch` for `stage: repair`
with the Issue's Assignees (the first Assignee, R4.20, as for every stage):

- `none` (no Assignee) → advice that no Nibfin station can run the repair agent;
- `ready` → W1, then the dispatch. A failed dispatch goes to R4.50.

The repair job (`nibfin run --stage repair`, `runRepairStage`) is one of the Issue's
jobs and has no post-stage route:

1. It reads the Issue and goes on only while the Issue derives `ineligible (pending)`
   and an `agent` record covers the current stop. When the Issue was paused or closed
   while the job was queued, it writes a `needs-person` record (the agent did not run)
   and runs nothing; otherwise it writes nothing.
2. It resolves the `repair` and `scope` skills and gives the read-only agent
   (`repairRole`): the Issue (body, labels, Assignees, Blocked by), the `pending`
   comment, the open pull request
   (head, the head's CI (required checks, or all checks when the base requires none,
   R3.57), failed Actions checks' log tails, changed files), the
   current record (followed by a line with the stop key's number of automatic steps and
   what it still accepts), the
   repository's open Issues without bodies, where the product authority is, the scope
   skill's `### Small amendments` section and the visibility. Every section is
   redacted of the token.
3. `parseRepairResult` accepts only these outcomes, each with its classes (R4.41,
   R4.48); anything else is an invalid result (see Results). Every result has
   `class`, a one-line `summary` and a non-empty `evidence` list.
   - `RERUN`: A, B or C.
   - `AMEND`: D; `body` (absent to keep it), `blockedBy` (Issue URLs) and
     `changeSummary`, with a body or an edge; the body keeps every `Origin:` line of the current body.
   - `DECIDE`: E; 2–4 `options`, each `title`, `consequence`, `issueChange` and
     `recommended`, exactly one recommended.
   - `FOLLOW_UP`: any class; `steps`, each `text` with an https `link` or a
     `command`; `bugReport {title, body}` for B, and only for B.

   `RERUN` is invalid once the stop's key has 3 automatic steps (R4.42); `AMEND` is
   invalid once it has one (R4.44, R4.47).

4. It reads the Issue again. Closed during the Job → no write (`ISSUE_CLOSED`).
   `pending` removed, or a new stop → no write. Paused → a `needs-person` record with the
   agent's class, summary and proposal, not applied. `AMEND` with a body that changed meanwhile → a `needs-person` record.
5. It acts. `handled` gains the stop's key only for `RERUN` and `AMEND`. The record is
   written first (W1) except for `AMEND` and a `RERUN` that reruns runs:
   - `RERUN` (class A, B or C) reruns the failed runs behind the stop, taken only from
     Core's own read of the Issue: the failed checks of the head's CI (required checks,
     or all checks when the base requires none, R3.57) that GitHub Actions created on
     the open pull request (`POST …/actions/jobs/{id}/rerun`, `rerunJob`), and the
     failed CD runs of the current branch's merged pull request
     (`POST …/actions/runs/{id}/rerun-failed-jobs`, `rerunFailedJobs`). The requests go
     first; only when GitHub accepted all of them is the record `repairing rerun`
     written, naming each run and "automatic rerun N of 3". A refused request fails the
     stage (R4.50) and counts nothing. `pending` stays and no stage is dispatched; the
     completion wake of the CI or the push run resumes the record, which removes
     `pending` once no check of an open pull request and no CD run of the merged one is
     pending, and routes the Issue;
   - a `RERUN` with no such run → record `repairing retry` ("automatic rerun N of 3"),
     remove `pending`, route once (`rerouteIssue`);
   - `AMEND` → the Issue changes first (R4.44): `updateIssueBody` (read back exactly)
     when the body differs, then `addBlockedBy` per URL (read back on both sides).
     Only then the record `repairing amend` says in the past tense what changed: the
     body with the change summary, each Blocked by added and each already present,
     or that nothing differed. Then remove `pending`, route once. A failed or
     unconfirmed Issue write throws before the record, so the record stays the
     earlier `agent` one ("being classified") and claims no change, and `pending`
     stays (R4.5, R4.50);
   - `DECIDE` → record `waiting-for-choice options` with the numbered options, the
     recommended one marked, and the advice to reply with an option number or in
     one's own words (or use the Dashboard), then remove `pending`; `pending` stays;
   - `FOLLOW_UP` → record `needs-person advice` with the numbered steps, and for B a
     bug report to file at `bugReportUrl` (nibfin-core's new-Issue page); `pending`
     stays.

Core performs every write; the agent holds no credential and must leave its workspace
unchanged. A failure Core catches in the repair Job (an invalid result, a usage limit,
a login or write failure) rewrites the `pending` comment with ``- Stage: `repair` ``
(R4.50). When the route resumes an `agent` record, the repair job ended without a
result (or was never dispatched):
`STAGE_REPAIR_ENDED` goes to R4.50 the same way, and the agent never runs twice for
one stop. That includes a crash between an `AMEND` Issue write and its record; the
Issue's edit history and timeline show what was applied. Such an end is detected on
the Issue's next wake; until then the reader shows `repairing`. When the route resumes an `amend` record (a crash after
the record but before the release), the change is done: it removes `pending` and
dispatches, as for `retry`.

### Reader rule

What the Dashboard shows for a `pending` Issue (R9.52) follows this rule; Core's part
of it is `recordApplies({ hasPendingLabel, pendingComment, lastUnlabeledPendingAt,
record })` (step 3):

1. no `pending` label → `null`;
2. `pendingComment` is the cause comment `currentCause([pending, scopeRequest],
   lastUnlabeledPendingAt)` picks: of Nibfin's marked `pending` and `scope-request`
   comments, those whose `updated_at` is later than the latest `unlabeled` event for
   `pending` (any, when there is none) are current, and the one changed last explains
   the stop; on a tie the `pending` comment, which every flow writes after a Scope
   comment for the same stop. A comment last changed before that event is never
   current, so an old cause never explains a new stop. The stop line Core writes into
   both comments (see Pending) makes a rewrite for a new stop always move `updated_at`;
3. the record applies only if the comment is current and `for` equals the digest of
   its body (stop line included);
4. the record applies → its `status`; otherwise `needs-person`.

Inputs: Nibfin's marked `pending` and `scope-request` comments' `key`, `body` and
`updated_at`, the latest `unlabeled` event for the label `pending` from
`GET …/issues/{n}/events`, and Nibfin's marked `repair` comment (all comments by
Nibfin's account only). `RepairStatusInput` keeps its shape: a reader passes the
comment `currentCause` picks as `pendingComment` and reads it with `readCause`; one
that passes only the `pending` comment shows a Scope stop as `needs-person`. A record
not tied to the current cause comment means `needs-person`, never `repairing`; only
`repairing` is left out of R9.1's count of Issues that need a person.

### Decision comment

The Dashboard writes `<!-- nibfin:decision option=n -->` (n ≥ 1) for option n
(R4.51). `parseDecision(body)` gives n when that marker
is the first line, or when the trimmed body is only a number; anything else names no
option.

The record's options are suggestions only (R4.51). The decision on an `options`
record (`readLiveDecision`) is the newest comment written by a Collaborator with
write access to the Issue's repository (`hasWritePermission`: `admin` or `write`,
which covers `maintain`; one read per login) among the Issue's comments (REST,
every page) in the decision window:

- created after the record's `updated_at`;
- when the latest `unlabeled` event for `pending` (`readLastUnlabeled`) is later
  than that `updated_at`, created at or before that removal. Otherwise `pending` is
  still on and the window has no end.

Comments without an author, empty ones (once trimmed) and machine-written comments
are skipped. A machine-written comment (`isMachineComment`) is one whose first
line is a hidden marker `<!-- <name>:<text> -->` (the name made of ASCII letters,
digits, `.`, `_` or `-`, starting with a letter or digit, and no space right after
the colon), other than the Dashboard's `<!-- nibfin:decision … -->`. This covers
Nibfin's own comments (`<!-- nibfin:<key> -->`, `<!-- nibfin:stop at=… -->`) and
the reports other tools post, such as a release gate's failure report, without
naming any tool: Nibfin and such tools write with the person's own account, so
only the leading marker tells them apart from what the person wrote. A person's
hidden note such as `<!-- TODO: x -->` (a space after the colon), a malformed
`<!-- nibfin: -->` and a marker after other text stay the person's words. A non-writer's comment is never the decision and does not
hide an older writer's comment. The decision takes one of two meanings:

- the Dashboard's marked comment, or a body that is only a number, when
  `parseDecision` reads it as an option the record lists → that option;
- any other body, an unlisted number included → a decision in the person's own
  words, handed to Shape as written with the record's options as suggestions. A
  number inside text is never read as an option.

The decision keeps the comment's id, URL, author and body (line endings `\n`,
trimmed). Applying it belongs to the Shape stage (see Chosen option). Removing
`pending` without a decision is one more run (R4.52): the route continues as usual,
and the removal makes that `pending` comment stale, so it is not repaired later.
The window ends at that removal, so a comment written afterwards never turns into a
decision and the route does not send the Issue to Shape for it.

## Harness

- `prepareStageJob(context, client, deps, skills)` runs right before a stage's first
  agent run, while the workspace still holds the base checkout. It compares
  `MemAvailable` of `/proc/meminfo` with `NIBFIN_MEMORY_REQUIRED` (below it:
  `STAGE_HOST_MEMORY_LOW`), reads `.nibfin/settings.json` (a `ConfigError` rejects the
  Job with its code and cause), resolves the text of each skill the stage's roles follow
  (`resolveRoleSkill`) and installs its tools once per Job with `prepareTools`. A branch
  or PR head checked out later never supplies a role's instructions.
- `runStageAgent(job, role, sections, defaults, check, { beforeRetry? })` takes the
  role's skill text the Job resolved (a skill it did not resolve is
  `STAGE_INPUT_INVALID`), composes the prompt (`composePrompt`: the skill, "Your role
  is …", the titled input sections and the role's Result format) and runs `runAgent`
  with the role's result schema and the tools as `pathEntries`. It returns the result
  `check` (the role's parser, given the facts the call site holds) reads from the
  CLI's structured output (see Results). `defaults` is the role's result for the
  scripted provider (see Scripted provider); a CLI run ignores it. Each call is a
  separate agent session, with the CLI's auto memory off, so roles share nothing
  except what the prompt and GitHub carry.
- **Models.** Each agent run uses the first of these that exists: the host's model
  (`--model`); the `models` entry of `.nibfin/settings.json` for the job's provider and
  the role's kind of work (`StageRole.work`); Core's default for the provider (Proposal
  R6.26, R6.27, R7.11, R7.12). The kinds of work are:

  | Key       | Roles                                                             |
  | --------- | ----------------------------------------------------------------- |
  | `scope`   | Investigation and Plan                                            |
  | `shape`   | Shape Author, its run after a chosen option, and Shape Validator  |
  | `deliver` | Writer, including CI, review, CD and conflict fixes               |
  | `accept`  | Accept sub agent                                                  |
  | `review`  | Pull request review                                               |
  | `repair`  | The repair stage's agent                                          |

  The key is separate from the skill: Investigation and the pull request review both
  follow the `shape` skill. The entries come from the base checkout `prepareStageJob`
  read, so a delivery branch or PR head cannot change the models of its own Job, and a
  resumed session gets the model of the role's first run. A name the CLI rejects fails
  the run like any other agent failure; Core tries no other model.
- **Read-only roles.** Right before the CLI starts (after rulesync has generated its
  files, through `runAgent`'s `beforeStart`), the stage records `HEAD` and
  `git status --porcelain --untracked-files=all -z`, which must be empty. Ignored
  files are not looked at: whether a run adds, removes or rewrites them (such as what
  the repository's install and test commands write) makes no difference, and Core
  removes nothing. A moved `HEAD`, or a changed, added or removed tracked or
  untracked file, fails the run with `STAGE_WORKSPACE_MODIFIED`, listing added (`+`)
  and removed (`-`) entries. The comparison runs after each run, the resumed one
  included, and before that run's result is checked, so a changed workspace stops the
  role before any retry and a change undone in the resume is still compared with the
  first record. A resumed run reuses the agent config the first run left, while every
  fresh run regenerates it.
- **Login.** On `AGENT_LOGIN_REQUIRED` the stage writes the marked `agent-login`
  comment on the Issue with the re-login command, then rethrows. The next successful
  agent run updates that comment to say it is resolved.
- **Progress.** Every exit of every stage that writes a next action also writes
  `progressed` (#674): `true` when the run wrote to GitHub (any request of its client
  other than a GET or a GraphQL query: comment, label, PR, merge, close), pushed, or
  re-read a PR head or stage other than the one it started with; `false` otherwise
  (ineligible start, nothing to do, wake-only redo, mergeability unknown, an unchanged
  comment that was not rewritten). Core uses it after the stage (see `src/route`).
- **Results.** Each role has one result definition (`StageRole.result`, built with
  the field helpers of `result.ts`): its outcomes, each field with a type (text, list
  of texts, enum, boolean, list of objects, nullable object) and a one-line
  description, the fields each outcome requires and those it may leave empty, and the
  role's note (its disclosure text). Three functions read that one definition:
  - `resultSchema` builds the JSON Schema the CLI gets. Its root is an object with
    an `outcome` enum; every object allows no other key and lists every field in
    `required`. Text and list fields are plain
    `string` / `array`; a field an outcome does not use is written `""` or `[]`.
    Only values without an empty form are unions with `null`: a nullable enum
    (`["string", "null"]` with `null` in `enum`, the Plan's `deduplication`) and a
    nullable object (`anyOf` of the object and `{"type": "null"}`, the repair
    `bugReport`). Every role schema stays within the CLI's documented limits
    (no optional parameter, at most one union, a few nesting levels); a test keeps it
    so.
  - `resultInstructions` builds the prompt's Result format: return the result through
    the CLI's structured output, not in the message text; each outcome with its
    fields; each field with its type and description; the note.
  - `checkResult` is Core's structural check. It rejects a value that is not an
    object, an unknown key at any level, an outcome outside the definition, a wrong
    type, a required field that is absent and a field with content the outcome does
    not use. `isAbsent` is the one rule for "absent": a missing key, `null`, an empty
    or whitespace-only string, or an empty list. It applies to every field but
    `outcome`, so the empty values the schema asks for, and scripted results that
    leave unused keys out, cost no retry. The checked value has every absent field
    left out.

  Each role's parser runs `checkResult` and then its own rules (non-empty texts, the
  pinned `reviewedHead`, `Origin:` and `Proposal rules:` lines, Issue URLs, keys and cycles, repair classes
  and the guard, the options and steps rules). Inside list items the parser applies
  `isAbsent` too: a Plan entry is a reuse entry when `reuse` is not absent, and one
  with a `repository`, `title` or `body` is rejected; an absent `blockedBy` or
  `notApplied` reads as `[]`; an absent step `link` or `command` is left out. An
  absent `body` in a choice or AMEND result means the body stays as it is, so Core
  never writes an empty Issue body. A failed check throws `ResultCheckError` with
  its reason only.

  `runStageAgent` treats a missing structured result ("the CLI returned no structured
  result": a refusal, or `error_max_structured_output_retries`) like a failed
  check. It logs the reason and resumes
  the same session once (`runAgent`'s `resume`, with the session id the CLI
  reported) with one Core text that states the reason and asks only for a valid
  result for the same role, with no other work and no file changes. The optional
  `beforeRetry` runs first; when it throws, no retry runs and its error propagates.
  The second result is checked the same way. Still invalid, or no session id to
  resume, is `STAGE_RESULT_INVALID`; its message holds both reasons (or the missing
  session), the last final message and, when one was returned, the last structured
  value as JSON, and the pending comment shows them. That one retry is part of the
  run, not a stage retry. `fencedBlocks` stays for the `nibfin-script` block.
## Token usage

Every agent run, a failed one, a usage-limit stop and the retry in the same session
included, is added to one marked `usage` comment on the run's Issue (`usage.ts`,
Proposal R6.36); a review run counts on its pull request's Issue. `runStageAgent`
writes it when the run ends, before the stage's other writes. The comment shows per
stage the runs, the four token totals, the retries' tokens and every provider and
model, then a total. A retry is every run of a role of a stage on the Issue other than
its first. It holds token counts only, never money.

A hidden record keeps one entry per job id and role, with the counted runs as
`<session>:<turn>`, so writing a run again never counts it twice. The session is the
CLI's; a run that reported none, and every `scripted` run, gets an id Core makes up
for that call, so a job run again counts again. A `scripted` run is recorded with
provider and model `scripted` and zero tokens.

A failed write is only logged: the stage's result and `pending` are unchanged, and the
write does not count as progress. A write refused because the Issue was closed ends
the Job instead. A record that cannot be read, such as an edited one,
is logged and left as it is. The record's format and its reader are
`usage-record.ts`, which needs no Node built-in, so the Worker reads the same records
for its usage tools (R14.25). Two jobs write one Issue's comment at once only after a
job is taken back from an offline host (R4.62); a lost update is then accepted. A run
whose job or Core dies before the write is not counted.

## Scripted provider

`scripted` is a test provider for e2e only (Proposal R8.26, R8.27). It runs every agent
role without an AI CLI, so an e2e run checks Nibfin's flow without spending a model quota
or depending on model output. Only nibfin-host's settings select it: a `scripted`
provider there, passed as `--provider` (R4.17, R4.18). Nothing in `.nibfin/settings.json`
selects a provider (its `models` only name models for `claude`, and
`scripted` is an unknown key there), and no Issue text does. Under `claude` a
script block is ordinary Issue text. The `--provider` error and `nibfin --help` name only
`claude`; the root README and the public docs do not mention `scripted`.

Only the agent call is replaced. `runStageAgent` still checks the skill, composes the
prompt (not sent), reads GitHub fresh before and after the run, holds a read-only role
to the workspace recorded right before it, and checks the scripted result with the
role's own parser, so publishing, labels, the PR, CI, review, merge and repair run as
for a CLI. The scripted run returns the result as its structured result (and its JSON
as the final message) with the session id `scripted`. When the result is invalid, the
stage's retry asks the run to continue: it returns the same result again without
`delay`, `fail` or file writes, so an invalid scripted result ends in
`STAGE_RESULT_INVALID` through the same path as a CLI's. The scripted run needs no login and runs no rulesync, login-status command
or `prepareHome`: it never writes the `agent-login` comment and resolves an existing
one like a successful CLI run. `--model` is accepted and ignored, and so are the `models`
of `.nibfin/settings.json`.

### Script

The Issue body (for Scope: the request) may hold one fenced block whose opening line
is exactly ` ```nibfin-script ` (a longer fence works, as in Markdown). It holds
a JSON object keyed by role name; a role it does not name takes its default.

````text
```nibfin-script
{
  "shape-author": {"result": {"outcome": "ready", "shape": "## Plan\nAdd docs/x.md."}},
  "deliver-writer": {"files": {"docs/x.md": "# X\n"}, "delay": 30},
  "pr-review": {"result": {"outcome": "problems", "problems": ["Name the file."]}},
  "repair": {"fail": {"code": "AGENT_USAGE_LIMIT", "reset": "2026-11-28T10:00:00Z"}}
}
```
````

Role names: `scope-investigation`, `scope-plan`, `shape-author`, `shape-validator`,
`shape-choice`, `deliver-writer`, `deliver-acceptor`, `pr-review` and `repair`.
Each entry may set:

| Field    | Meaning                                                                    |
| -------- | -------------------------------------------------------------------------- |
| `delay`  | Whole seconds, 0 to 3600, the run waits before it finishes                 |
| `result` | The role's result object as written: any outcome the role takes,         |
|          | send-backs, `blocked` and repair `DECIDE` options included. A `pr-review` |
|          | result without `reviewedHead` gets the pinned head                        |
| `fail`   | `{"code": "AGENT_RUN_FAILED"}` or `{"code": "AGENT_USAGE_LIMIT"}`, the     |
|          | latter with an optional `"reset"` (UTC, `2026-01-02T03:04:05Z`): the run   |
|          | fails with that `AgentError` and exit code 1, handled like a CLI's        |
| `files`  | `deliver-writer` only: repository-relative path to UTF-8 content          |

`result` and `fail` exclude each other. The whole script is checked before any role
acts on it: a second block, text that is not JSON, an unknown role or field (such as
`provider`), a wrong type or an out-of-range value is `STAGE_INPUT_INVALID` ("The
nibfin-script block is invalid: …") and nothing is written. Each run reads the body
fresh, so an e2e test edits the script between runs; a role cannot change its result
from one run to the next by itself.

The Writer writes `files` (with none, its default file; `{}` writes nothing), then
`git add` and, only when something is staged, commits "Apply the scripted change"
with Core's commit identity. A path must be relative, with no empty, `.`, `..` or
`.git` segment; every existing component must be a plain directory (the file itself
a plain file), not a symlink; all paths are checked before the first is written,
under the workspace's real path. Git runs locally with the allowlisted environment,
without the token. Protected paths are not filtered here: Deliver's protected-path
guard stops them as it would an agent's commit. Core's pusher pushes the commit.

### Defaults

Without a script entry, each role takes a fixed action that completes the Issue:

| Role                  | Default result                                                    |
| --------------------- | ----------------------------------------------------------------- |
| `scope-investigation` | `feasible` in the request repository                              |
| `scope-plan`          | `PLAN_READY`, verified: reuse each of the request's own Issues,   |
|                       | else one new Issue in the request repository with the request's   |
|                       | title and body (its script block included) and its `Origin:` line, |
|                       | plus `Proposal rules: none` when the body has no such line       |
| `shape-author`        | `ready` with a short fixed Shape naming `scripted/issue-<n>.md`     |
|                       | and the line `Proposal rules: none`                               |
| `shape-validator`     | `approved`                                                        |
| `shape-choice`        | `amend` with no Issue change                                      |
| `deliver-writer`      | `done`, after committing `scripted/issue-<n>.md`, one fixed line   |
| `deliver-acceptor`    | `pass`                                                            |
| `pr-review`           | `clean` at the pinned head                                        |
| `repair`              | `RERUN`, class A; once the cause had 3 automatic steps (R4.42),  |
|                       | `FOLLOW_UP`, class C, with one step linking the Issue             |

A `delay` holds the role like a slow agent: a close or Issue edit meanwhile is seen by
the stage's usual re-checks after the run, and so is a pause, except by Shape and
Deliver, which finish their run. `NIBFIN_PROVIDER=scripted` is accepted without being
listed in the provider error (R8.26).

## Scope stage

`runScopeStage(context, client, deps?)` (`nibfin run --stage scope ...`) runs for an
open `request` Issue without `scope` (Proposal R3.2–R3.11, R4.8; #734, #735, #736). Both
roles are read-only and get every GitHub fact from the stage, since they hold no
credential (`scope-sources.ts`, `src/github` "Request sources"):

1. Reads the snapshot. When `deriveStage` is not `scope`, it logs the actual stage and
   ends with no next action, before any agent or write.
2. `prepareStageJob` resolves the `shape` and `scope` skills (built-in plus
   `.nibfin/settings.json` `extend`/`override`) from the request repository's base checkout.
3. Reads the request's text and Assignees, its own Issues (`readOriginIssues`), the
   request repository's inventory with its visibility, and the GitHub Actions runs the
   request names (`namedRuns`: every `https://github.com/<owner>/<repo>/actions/runs/<id>`
   in its title or body, also with `/job/…`, `/attempts/…`, a query or inside a
   Markdown link; once per case-insensitive repository and id, in order, at most
   `maxNamedRuns` (10), the rest listed as not read). For each run it reads the jobs of
   the latest attempt (`readRunJobs`) and each failed job's last 200 log lines
   (`jobLogTail`, "The job log is not available." on a 404), with Core's token
   redacted. A run or log that GitHub answers, after the retries, with a 4xx that is
   not a rate limit is shown as unreadable with the operation, HTTP status and
   GitHub's own message when it has one (R1.14), and the stage goes on; any other
   failure (no response, 5xx, rate limit) is thrown like the other source reads. Both
   roles get a "Failed runs the request names" section only when the request names a
   run; it says that log text from a repository not listed as public in Visibility is
   private material for disclosure. It also reads the Issues the request's title or body
   names (`namedIssueRefs`: full Issue URLs and `#<n>` in the request repository, once
   each, without the request itself, at most `maxNamedIssues` (30)). Both roles get an
   "Issues the request names" section with each one's delivery, state and first
   Assignee, or why it was not read (a pull request, a `NOT_FOUND` or 4xx answer, past
   the bound); titles and bodies are not copied. Then it runs the Investigation
   (`scope-investigation`, skill `shape`, "Feasibility of a request"): `feasible` (with
   the `repositories` the work touches), `already-covered` (with `covering`, an Issue
   URL or null), `not-feasible` or `needs-person`. No Validator checks it (R3.11).
4. Only when feasible: reads the inventory of every named repository, checks whether
   each Assignee can be assigned in each of them (a 404 is "not assignable", not
   retried), and runs the Plan (`scope-plan`, skill `scope`, `## Requests`). It returns
   `PLAN_READY` with `deduplication`, `report`, `issues` (new `{key, repository,
title, body, blockedBy}` or reused `{key, reuse, blockedBy}`) and an optional
   `rootCause` (the URL of the delivered Issue that caused the failure), or `PLAN_BLOCKED` /
   `AUTHORITY_UPDATE_REQUIRED` with `reason`. The parser rejects an empty list,
   missing or duplicated keys, a repository without an inventory, an empty title or
   body, a body without the line `Origin: <request URL>`, a `reuse` that is not one of
   the request's own Issues (or is reused twice), and a `blockedBy` entry that is
   neither a key nor an Issue URL, a self-edge or a cycle, and a `rootCause` that is not
   an Issue URL (`STAGE_RESULT_INVALID`).

   It also rejects a new Issue body without exactly one `Proposal rules:` line in the
   format under "Shape results", or with an id that the Job's Proposal file does not
   have or marks as deleted (R3.74). Without a Proposal (the repository is in no
   project with a version), or when the file cannot be read, only the format is
   checked: the Job log and the published `scope-request` comment say that ids were not
   checked, and why.
5. Re-reads the snapshot and the request text: not at `scope` any more (`pause`,
   `pending`, closed, `scope`, no Assignee) ends without writing (R4.12, R4.13); a
   changed title or body starts again at step 3, without a limit.
6. Acts, writing the marked `scope-request` comment (updated in place on a redo,
   R3.42), the `pending` label and the close (every agent run also writes the `usage`
   comment, see Token usage):
   - already covered: the comment with the reason, the covering Issue and the Token
     usage section, a re-check
     of step 5, then `closeIssueAs(..., "not_planned")` (R3.8);
   - not feasible, needs a person, `PLAN_BLOCKED`, `AUTHORITY_UPDATE_REQUIRED` or
     `PLAN_READY` with unverified deduplication: the comment says only a person can
     decide, with the verdict, the reason (or the report), the request's own Issues
     with their state and that removing `pending` restarts the feasibility check,
     after the stop line (see Pending); then `pending` (read back, else
     `GITHUB_WRITE_UNCONFIRMED`). The Job exits 0, so the
     generic `pending` comment is not added (R3.9, R3.10, R4.3);
   - a verified `PLAN_READY`: `deps.publish(scope, plan)` gets the `RequestPlan`
     (request URL, Investigation reason, report, Issues, `rootCause`) in memory, never from Issue
     text (R3.7), with the request's Assignees from step 5 and a `recheck` that
     repeats step 5 on fresh reads. Publication follows below.
7. Publication (`publishRequestPlan`, `scope-publish.ts`; #736, R3.3–R3.6, R3.42)
   runs no agent: every read and write uses Core's client (R3.48, R3.49). It follows
   the scope skill's `## Publish` and `## Requests` rules:
   1. Refresh, read-only, before any write. The request's own Issues are read again
      (`readOriginIssues`): one the plan does not reuse, or a reuse that is no longer
      among them (discarded since the Plan), is `REPLAN_REQUIRED`. So is a reused
      Issue that already has `scope` or is closed and that the plan would give a
      Blocked by edge it does not have. Each new Issue's repository inventory is read
      once: closed Issues discarded as not planned or duplicate are ignored; one open
      Issue with the exact title and body, not one of the request's own, is adopted as
      that entry (its cross-reference may lag behind its creation, the same-title
      second net); any other exact-title match is `REPLAN_REQUIRED`. Then
      `PUBLICATION_BLOCKED`: a request without Assignees, an Assignee that cannot be
      assigned in the repository of an open new or reused Issue, or a URL blocker
      that cannot be used (below). Read failures here are thrown (generic `pending`,
      nothing written).
      Each distinct URL blocker is resolved once, and the resolved edges are what the
      checks above, the cycle walk and the writes use; the plan itself is not changed.
      Its repository must be the request's or a new or reused Issue's, or one
      registered with the Worker for this installation (R4.33;
      `readInstallationRepositories`, read only for such another repository).
      Nothing is read from a refused repository. The plan's own request is refused. A
      request (`request` without `scope`, not closed as `delivered`) never gets
      `delivered`, so an edge to it would never clear: when closed as completed, the
      edges go on the open Issues among those it published (`readOriginIssues`, with
      `scope`) instead, each in an allowed repository, and the log names them; when
      all of those are `delivered`, there is no edge. A request that is still open
      (it has not published, or not finished), closed in another way, closed without
      a published Issue, or whose published Issues are all closed but not all
      `delivered`, is refused. Every refusal names the plan key and the planned URL.
      A refused URL is compared as planned for the replan check and is not followed
      by the cycle walk.
      The request's own blocking edges move at publication: the moved Issues are the
      open Issues the request blocks (`readBlocking`), except the plan's own Issues,
      and their targets are the open slots (new Issues and open reused or adopted
      ones; a closed reused Issue is never a target). With moved Issues but no target,
      or when a moved Issue is already upstream of a target, the verdict is
      `PUBLICATION_BLOCKED` and the request keeps its edges. The cycle walk is
      read-only: it goes upstream from all targets at once along open Blocked by
      edges, a slot's resolved edges (keys and URL blockers) plus, for an Issue that
      exists, its Blocked by on GitHub (the reused and adopted Issues' known edges,
      `readIssueRecord` for any other Issue it reaches, URL blockers' chains
      included). It reads each Issue at most once and follows no closed Issue: a closed
      blocker either clears (`delivered`) or stops what it blocks with `pending`
      (see `src/route`). The reason names the moved Issue and the target it is
      upstream of.
      With a `rootCause`, the refresh also picks whom to assign (R3.70): that Issue's
      first Assignee when it is readable, `delivered` and has one who can be assigned in
      the request's repository and in every open new or reused Issue's. Otherwise the
      request's Assignees stay, the log says why, and publication goes on. When the
      person is picked, the first write makes them the request's only Assignee (added,
      then the others removed), unless they already are.
   2. Creates each remaining new Issue in plan order with title and body only (no
      labels or Assignees, so it is not eligible for Shape) and reads back its title,
      exact body and open state (`createIssue`, `src/github` "Writes").
   3. Adds every resolved native Blocked by edge (`addBlockedBy`); both directions
      read back.
   4. `recheck`: no longer at `scope` (`pause`, `pending`, closed, …) stops; an
      edited request starts the next round at step 3, without a limit.
   5. Only now, for each open new, reused or adopted Issue: the request's Assignees
      (`addAssignees`, read back; after a reassignment the picked person becomes the only
      Assignee, `removeAssignees` included), then `scope` (read back). Adding `scope` fires
      that Issue's own `labeled` route for Shape. Closed reused Issues are listed but
      never written; reused bodies are never changed.
   6. `recheck` again. Then each moved Issue is made Blocked by every target
      (`addBlockedBy`), and the request is removed from its Blocked by
      (`removeBlockedBy`, `src/github` "Writes"); both directions read back, so the
      request closes only after every move. A failure here ends like any other write
      (`PARTIAL_PUBLICATION` or `PUBLICATION_BLOCKED`, R3.9); the rerun reuses the
      Issues, adding an edge again is a no-op, and only the Issues still blocked by
      the request are listed as moved.
   7. The `scope-request` comment lists every created, reused or adopted Issue by key
      and URL, then the moved Issues under `Moved Blocked by:` (left out when there
      are none), why Proposal rule ids were not checked (when they were not) and the
      Token usage section, and `closeIssueAs(..., "completed")`.
      Exit 0. A request closed in
      any other way (R3.8, or by a person) keeps its edges; its downstream Issues get
      `pending` from their routes.

   Any other end asks a person on the request with the `scope-request` comment and
   `pending` (R3.9, R3.10, R4.3, R4.5). The comment has the verdict, the reason, the
   Issues published so far by key and URL and the request's own Issues, after the
   stop line (see Pending):
   - `REPLAN_REQUIRED` or `PUBLICATION_BLOCKED` from the refresh: nothing else is
     written; the Job exits 0.
   - a write that fails or cannot be confirmed (from step 2 on): the verdict is
     `PARTIAL_PUBLICATION` when a write took or may have taken effect, otherwise
     `PUBLICATION_BLOCKED`. The Job log gets `nibfin: <code>: <message>` (R1.14); the
     comment also carries the generic `pending` comment's content (`pendingBody`:
     code, run, message, usage-limit and temporary notes), its stop line the same
     code, run, temporary flag and reset, which the repair stage reads (see Reading the
     cause comment), and it is written once more with a pointer to the run log when
     GitHub rejects it (`upsertCauseComment`).
     After `pending` the stage throws `PersonAskedError`: the Job exits 1 with the
     write's code, and the CLI adds no second comment and does not route after the
     stage. When that comment or label cannot be written, the original
     failure is thrown and the CLI's generic `pending` applies.

   Every write is repeat-safe, so a redo converges: removing `pending`, or the next
   routed event after a crash, runs the stage from the Investigation, whose Plan
   reuses the Issues already created through their cross-references (or the
   same-title adoption), and publication writes only what is missing. An Issue that
   has `scope` already had all its edges.

Role notes bind every posted `reason` (and the report) to the request repository's
visibility and each new Issue to its target's; `internal` counts as private. Agent,
result and GitHub failures are thrown with their codes and end in the generic
`pending` (`src/cli/run.ts`), except a failed publication write, which step 7 handles.
After a Scope run Core dispatches only its wakes, never the request's own route (see
`src/route`); the Worker starts one job per Issue at a time, so two runs on one
request never overlap.

## Shape stage

`runShapeStage(context, client, deps?)`:

1. Reads the snapshot and the choice (`readChoice`). The stage is derived with
   `deriveRunningStage`: `pause` and `pending` do not stop a dispatched Shape run, at
   its start or later (Proposal R4.12, R4.13). When it is not
   `shape`, and is not a delivery stage with a pending choice, it logs the actual
   stage and exits 0 without running a role, so a run after publication does nothing
   (at a delivery stage it may still name a next action, see Shape reported wrong).
   A pending choice is applied first (see Chosen option); the steps below run on the
   Issue as it is afterwards, and only when it then derives `shape`.
2. Reads the sources: the Issue's title, body and URL, and for each Blocked by Issue
   its URL, title, body and marked `shape` comment. An upstream Issue in another
   repository is flagged: its source is not in the workspace, so the Author reports a
   gap instead of guessing.
3. With a pending `shape-wrong` report the existing Shape is not validated: the
   Author rewrites it ("Rewrite the Shape: the previous one was found wrong") from
   the "Previous Shape" and "Why the previous Shape is wrong". Otherwise, with an
   existing marked `shape` comment (and no `shaped`) the Validator checks it first;
   else the Shape Author proposes one.
4. The Shape Validator runs separately with only the sources and the proposed Shape,
   plus the reason while a `shape-wrong` report is active (then it also checks that
   the Shape resolves it). In a revision round it also gets the previous proposed
   Shape and the previous Validator findings, so it can compare the versions; the
   first round is unchanged. It never sees the Author's reasoning.
   `changes-required` sends its findings and the previous Shape (and an active
   reason) to the Author for a revision and a fresh validation, without a round
   limit; each round is logged.
5. Before publishing, the stage reads the snapshot and the sources again. If the
   Issue is no longer at the Shape stage (closed, unscoped, blocked, …) it stops
   without publishing; `pause` or `pending` added during the run does not stop the
   publication. If the Issue's title or body changed, a fresh validation runs against
   the new text.
6. It writes the marked `shape` comment (an unchanged body is not rewritten) and
   confirms it with one read of its body and Shape version: when the body changed,
   the version must have changed too. It then rewrites an active `shape-wrong`
   report as resolved, adds `shaped`, checks the read-back labels and marks an
   earlier `shape-blocked` comment resolved. A failed read-back is
   `GITHUB_WRITE_UNCONFIRMED`.
7. **Next action.** After a rewrite (this run resolved a `shape-wrong` report) it
   re-reads the snapshot and writes `shapeNextAction` of the derived stage; every
   other exit, including a first Shape and every failure, writes none.

Results:

- Author: `{ outcome: "ready", shape }` or `{ outcome: "blocked", reason }`.
- Validator: `{ outcome: "approved" }`, `{ outcome: "changes-required", findings }`
  or `{ outcome: "blocked", reason }`.

`shape`, `reason` and each finding are non-empty strings; `findings` is a non-empty
list; `shape` must not start with `<!-- nibfin:`. A `shape` may hold at most one line
starting with `Proposal rules:` at column 1 (fenced blocks included), and that line must
be the label, a space and then `none` or distinct `R<digits>.<digits>` ids separated by
`, ` (the format an Issue body's line has too). A `shape` without the line is accepted: whether the product authority calls for
one is the Validator's check. A `blocked` result from either role
writes the marked `shape-blocked` comment with the reason and stops with
`STAGE_BLOCKED`. The prompt tells both roles that `shape` and `reason` are posted as
written, so they follow the skill's Disclosure rules.

### Chosen option

When a Collaborator decided on Nibfin's `options` repair record (see Decision
comment: an option or their own words) and `pending` is removed, the next Shape run
applies the decision's Issue change before it shapes (Proposal R4.51).

Nibfin's marked comment `<!-- nibfin:choice -->` (one per Issue) stores the choice
and records the change. Its next line is the state line:

```text
<!-- nibfin:choice-state for=<record digest> option=<N> comment=<id> status=<status> -->
```

`option=<N>` is there only for a decision that names an option. `for` is the
options record's `for`, `comment` the decision comment's id. Then who decided where
(the login in backticks, no `@`): "Option N was chosen by …" for an option, or
"… decided in their own words in …" otherwise. Then `- Reason of the stop:` (the
record's Reason), `- Status:` and, while applying or once applied, `- Change:` with
the role's one-line summary, `- Blocked by to add:` and one `- Not applied:` line
per part of the decision Core does not apply; `dropped` says why. Then the named
option's text from the record under `### Chosen option` or, for own words, the
record's options under `### Suggested options` (when it lists any), so the choice
survives a later record. The decision's text as written comes last, under
`### Decision`. Option texts never hold a `### ` line, so the first `### Decision`
heading is the boundary, and the header lines are read only before the first section
heading: a decision's own text cannot fake them. `formatChoice` writes it,
`parseChoice` reads it; a missing part is no choice. A body without `### Decision`
(stored before own-words decisions) is read as an option choice with an empty text.

`readChoice` gives the state: one decision per options record, so a stored choice
for the live record that is `applying`, `applied` or `dropped` stands; otherwise a
live decision is `new`, or `chosen` when it is the stored one. `sameDecision`
compares the record, option, comment and text, so a newer decision or an edit of the
decision comment replaces a stored `chosen` one; from W1 on nothing replaces it.
Without a live decision (the record was replaced by a later stop), a stored `chosen`
or `applying` choice stands. A choice is pending while `new`, `chosen` or
`applying`; the route sends a delivery-stage Issue with a pending choice to Shape
(see `src/route`).

`applyChoice` runs after `prepareStageJob`:

1. `new`: W0 stores it as `chosen`. A decision too long for a comment fails here
   with the GitHub write error, before anything is applied.
2. `applying` (an earlier run stopped after W1): W writes `dropped` and the run stops
   with `STAGE_CHOICE_INTERRUPTED` (not temporary): the decision may be partly
   applied, so a person checks the Issue against the `choice` comment and removes
   `pending`. An Issue edit is never repeated blindly.
3. `chosen`: the read-only role `shape-choice` ("Shape Author (chosen option)",
   skill `shape`) gets the Shape sources and a `Decision` section: the author and
   comment URL, the record's Reason, the named option's number and text (or, for own
   words, the record's options as suggestions) and the decision as written. Its task
   says the options are suggestions and does not assume one was chosen. It returns
   `{ outcome: "amend", body, blockedBy, changeSummary, notApplied }` (`body` the
   complete new body, absent to leave it as it is; `blockedBy` Issue URLs to add;
   `notApplied` every part of the decision that is not a body or Blocked by change,
   such as a label, a CI rerun or closing the Issue, absent or empty when there is
   none) or `blocked`. `parseIssueAmendment` checks it as for the repair agent's
   AMEND, except that an empty change is valid: the decision may leave the Issue as
   it is. A dropped `Origin:` line, another URL or an invalid `notApplied` is an
   invalid result, retried once and then `STAGE_RESULT_INVALID` (the choice stays
   `chosen`).
4. `blocked`: W `dropped` with the reason, then the `shape-blocked` comment and
   `STAGE_BLOCKED`.
5. Recheck from GitHub: closed or otherwise ineligible → nothing written, no next
   action (the wake that clears it routes Shape again), while `pause` and `pending`
   do not stop the run; a newer or edited decision, or
   a change of the Issue body, title or Blocked by → back to 1 with the fresh reads,
   without a limit; a choice no longer pending → nothing applied.
6. W1 `applying` with the change and the `Not applied:` lines; W2 `updateIssueBody`
   when the body differs; W3 `addBlockedBy` per URL (an existing edge is skipped); W4
   only when W2 or W3 changed something on a `shaped` Issue: removes `shaped`
   (R3.39's precedent), checked by the read-back labels; W5 `applied` with what
   changed or "No Issue change." and the `Not applied:` lines. With any of them, the
   status says that the body and Blocked by changes were applied and that the parts
   under Not applied are for a person. Core never performs them: no label, CI rerun or
   closing. Agent text is redacted of the token.
7. The run reads the Issue again. At `shape` (no `shaped`, or W4 removed it) the
   usual flow follows on the changed Issue: an existing Shape is validated first,
   publication adds `shaped` back and delivery continues. At a delivery stage (the
   decision left a shaped Issue as it was) no Shape round runs: the run writes no next
   action with `progressed` true, and the re-route after the stage
   (`continueAfterStage`) dispatches what the route asks for that delivery stage on
   the same wake (Review, a Deliver fix, finish, or nothing while an approval wait
   waits).

A crash before W1 runs the role again on the next wake. The repair stage keeps a
decision that was not stored yet before it replaces its record (see What decides).

## Deliver stage

`runDeliverStage(context, client, deps?)`:

1. **Eligibility.** First, at any delivery stage (any or no reason) with a pending
   `shape-wrong` report, no Writer runs: it removes `shaped`, confirms it and asks
   for the Shape stage (a redo after a crash between the report and the label).
   Then the snapshot must fit the reason: none → `deliver`; `ci-failure` →
   `ci-failed`; `review` → `review` with the actor's marked `review` comment on the
   PR whose `Reviewed head: <sha>` line equals the PR head and whose
   `Reviewed Shape: <v>` line equals the current Shape version; `cd-failure` →
   `cd-failed` (work on `nextFixBranch`), or `deliver` on a fix branch (a redo);
   `conflict` → `conflict` (the open PR conflicts with its base). Under after-merge
   verification `ci-failure` and `cd-failure` never fit. Otherwise it logs the stage
   and exits 0. The stage is derived with `deriveRunningStage`, here and at every later
   re-check: `pause` and `pending` do not stop a dispatched Deliver run, which finishes
   its pushes, pull request or `shape-wrong` report (Proposal R4.12, R4.13).
2. **One Writer.** Nothing is read or checked here: the Worker starts one job per
   Issue at a time, and a started job stays started until its host acks it after the
   container exited, or until the host has been offline past the Worker's limit and
   the job is taken back, which counts as stopped (Proposal R3.44, R4.23, R4.36,
   R4.62). This does not hold after a host is revoked: the Worker then requeues its
   started jobs while their containers may still run until their token expires (at
   most an hour), and Core cannot tell such a requeued Deliver from a first one.
3. **Branch.** The base is the workspace's checked-out branch. Before anything else
   on it, Core builds the protected set from that base checkout (see
   [Protected paths](#protected-paths)). Core fetches the base and the
   Issue branch (unshallowing a shallow checkout), checks out the pushed branch or
   creates it from `origin/<base>`, and sets the local commit identity to the actor
   (`<id>+<login>@users.noreply.github.com`).
4. **Writer** (writable, `deliver` skill) with the Issue, the approved Shape, the
   delivery mode with, under after-merge verification, the declared `checks` or that
   none are declared (the Acceptor gets both too, Proposal R3.59), the branch rules
   and, for a fix run, the fix context. `blocked` writes the marked
   `deliver-blocked` comment and stops with `STAGE_BLOCKED` (after the final push
   below). A `done` Writer must leave the branch checked out, no uncommitted changes
   and commits ahead of `origin/<base>`. `shape-wrong` (the Shape conflicts with the
   current Issue or product authority) gets the same final push as `blocked`
   (none with an open PR), then a re-check: when the Issue is still eligible it
   writes the marked `shape-wrong` report for the Shape version the Writer was given,
   removes `shaped`, confirms it and asks for the Shape stage; otherwise it stops
   without writing. No Acceptor runs.
5. **Closing keywords.** A commit ahead of the base whose message would close this
   Issue (`Closes #n`, `fixes owner/repo#n`, the Issue URL, …) goes back to the
   Writer as a defect; the PR body is `Part of #<n>`.
6. **Accept** (read-only, `accept` skill, a fresh run each time) runs only after the
   [protected-path check](#protected-paths) passes. It gets the Issue, the
   Shape, the local diff against `origin/<base>` and the fix context, never the
   Writer's output. `defects` go to the Writer, then a fresh Acceptor; there is no
   round limit. `blocked` writes `deliver-blocked` and stops. When the branch was
   rebased after a pass (the base moved, step 7, or a `conflict` fix, whose open PR
   head Core pushed only after a pass), Core compares that passed head with the
   rebased branch (`git range-diff`). When every commit is unchanged (the rebase met no
   conflict and nothing else changed), the pass stands and no Acceptor runs.
   Otherwise the Acceptor also gets the passed head, its merge base and the
   `git range-diff` command, so it reviews only what the rebase changed. The passed
   head is kept until the next pass.
7. **Base refresh.** After a pass Core fetches `origin/<base>` from GitHub again into
   its repository and the workspace (the Writer has no credentials to fetch). When
   the head no longer contains it (`merge-base --is-ancestor`), the base moved
   during the run: nothing is published, and the Writer gets one defect naming the
   new base head, asking it to rebase onto `refs/remotes/origin/<base>`, resolve
   conflicts keeping the base's work and rerun the affected checks, with the new
   base commits (below). A fresh Acceptor follows; there is no round limit.
8. **PR.** After a pass on a head that contains the base it re-checks eligibility,
   pushes what is pending and opens the PR (`<Issue title> (#<n>)`), or reuses the
   branch's open one, and marks an earlier `deliver-blocked` comment resolved. It
   then reads the snapshot fresh until GitHub computed the open PR's `mergeable`
   (at most 5 reads, 3 s apart; still unknown, it logs that and the CI rules apply).

Fix context: `ci-failure` lists the failed checks of the head's CI (required checks,
or all checks when the base requires none, R3.57; titled "Failed required checks" or
"Failed checks") with URLs and, for a
GitHub Actions check run (app `github-actions`, whose check-run id is the job id),
the last 200 lines of the job log; other checks and statuses get their URL only.
`review` gives the review comment and the unresolved review threads that are
findings (see [Review threads](#review-threads)), each with its id, location, URL,
counted comments and, once per review, that review's text; or says that no thread
is open. The Writer may return `replies` for them (`{ thread, reply }`, only listed
ids, once each). On a branch whose head is still the one the run started from, a
listed thread without a reply is a defect. The Acceptor gets the proposed replies
and checks that each thread is fixed by the diff or answered correctly. After the
push and the PR, the run reads the threads again: for each listed or answered one
still unresolved it posts the reply of the passed round, if any, and resolves it,
unless a counted comment the Writer did not see has arrived. The `review` comment is
not written here. `cd-failure` at `cd-failed` lists the failed runs
of the stage's own `runs`, with their merged PR and merge commit: the Issue's own
merge, the previous Issue's fix on a newer base head (`failedOn`), or the Issue's
failed runs on paths that fix did not re-run (#772). On a fix-branch redo it lists the
failed CD runs of the newest merged PR whose CD failed. Each run comes with the log
tails of its failed jobs (`filter=latest`). `conflict` gives the PR, that it conflicts with the base and what
to do (as for a moved base), and the new base commits. Log text is redacted of the
token.

New base commits: the commits of `origin/<base>` the head lacks (`%h %s`, newest
first, at most 50 and a count of the rest), each with the pull requests GitHub
associates with it (`GET …/commits/{sha}/pulls`) and the Issues each links in its
description (`Part of #<n>`, closing keywords) with their titles and URLs. A failed
read is `GITHUB_READ_FAILED`.

### Pushes

Core pushes; the agent has no credentials. Core talks to GitHub only from its own
bare repository, created for the run outside the workspace (`mkdtemp` under the
system temp directory) without a template and removed when the run ends. It fetches
the base and the Issue branch from GitHub into that repository, and the workspace
fetches them from there. Before each push it fetches the branch from the workspace
into its repository (without the token) and pushes from there to the explicit
`https://github.com/<owner>/<repo>.git` URL. So the workspace's `.git/config`
(`url.*.insteadOf`, `pushInsteadOf`, `http.proxy`, `http.sslVerify`, hooks, …),
which the Writer can change, never applies to an authenticated command.

Each remote call (`ls-remote`, `fetch`, `push`) gets the header
`AUTHORIZATION: basic <x-access-token:token>` through `GIT_CONFIG_COUNT=1`,
`GIT_CONFIG_KEY_0=http.https://github.com/.extraheader` and `GIT_CONFIG_VALUE_0` in
that one child's environment, never in arguments or a config file. Commands in
Core's repository ignore the global and system config (`GIT_CONFIG_GLOBAL=/dev/null`,
`GIT_CONFIG_NOSYSTEM=1`) and run without hooks (`core.hooksPath=/dev/null`,
`--no-verify`), credential helpers, askpass programs or push signing, with only the
remote URL's protocol allowed (`GIT_ALLOW_PROTOCOL`). Git output is redacted of the
token and the header.

In an agent job every Git call, the authenticated ones included, runs as
`/usr/bin/git` with the login folder covered (see "Commands Core starts itself" in
`src/agent/README.md`): the workspace's hooks and configured programs still run, but
cannot reach the login. The host's Git runs as it is.

- **Lease.** Every push is `--force-with-lease=refs/heads/<branch>:<expected>`, where
  `<expected>` is the last head Core pushed, or the head fetched before the first
  push; empty (the branch must not exist) while it was never pushed. A rejected
  lease is `STAGE_PUSH_REJECTED` and is never retried as an overwrite; so is any
  other rejection, with a named cause for a missing workflows permission.
- **Nothing ahead.** A head without commits ahead of `origin/<base>` is never
  pushed, so a Writer that returns without commits leaves no remote branch.
- **Order.** Pushes run one at a time; requests during a push collapse into one
  follow-up push of the then current head. Right before each push Core re-reads the
  snapshot; when the Issue is no longer eligible for this reason and branch (closed,
  unscoped, …; not `pause` or `pending`) it stops pushing, writes nothing more and
  exits 0.
- **Branch without an open PR** (no reason, `cd-failure`): while the Writer runs,
  `fs.watch` on the directory of the branch's loose ref (`git rev-parse --git-path
refs/heads/<dir>`) triggers a push whenever `refs/heads/<branch>` changed. The
  watch is re-armed after an error or when the directory was replaced (Linux
  watches the inode). With the reftable ref backend there is no loose ref, so the
  run logs that progress is saved by the final push only. Core pushes once more when
  the Writer returns, also when it is blocked or its run failed.
- **Branch with an open PR** (`ci-failure`, `review`, `conflict`): Core pushes only
  after Accept passes.
- **Protected paths.** Before each push, after the "nothing ahead" check, Core checks
  the head for protected paths (below). A head that fails is not pushed and fails
  like a rejected push: no later push happens in the run, and `flush` reports it.

### Protected paths

Proposal §3 forbids the agent to change its own execution policy. Core enforces it
for every head it pushes or hands to an Acceptor. GitHub's own workflow-file
protection does not apply, because the token has the `workflow` scope.

- **The set.** `protectedPaths` builds it once per run from the base checkout,
  before the Issue branch is checked out. Its config is the base checkout's
  `.nibfin/settings.json`, the one the run's agents read their role skills from. It
  contains:
  - the directories `.github/workflows/`, `.nibfin/` and `.rulesync/`;
  - the files `.nibfin.json`, `CODEOWNERS`, `.github/CODEOWNERS` and
    `docs/CODEOWNERS` (where GitHub reads CODEOWNERS);
  - every `skills.<role>.path` in that config, wherever it lies. Core's own
    `skills/` directory is product source and not protected.
- **Symlinks.** Each named path is resolved one part at a time in the base
  checkout, as the OS does. Every symlink on the way is protected, and so is the
  real path it resolves to inside the workspace, with the kind of the named entry
  (`.rulesync → config/rules` protects `config/rules/` as a directory). A link
  that leaves the workspace is protected, but its target is not. A missing part
  ends the walk.
- **Matching.** A path matches an entry when it is the entry, lies below a
  directory entry, or is a parent of the entry. Git lists a symlink or a file that
  replaces a directory under its own path, so adding, removing or retargeting a
  parent (`docs → evil`) of a protected path matches. Matching is case-sensitive.
- **Comparison.** In Core's repository, Core compares the head with the current
  tree of `refs/remotes/origin/<base>` (`git diff --name-only --no-renames`,
  two-dot). Any protected difference in content, mode, type or existence stops
  the run. That includes one the head only carries because it is behind the base.
  A merge-base diff tells which paths the branch changed itself.
- **Where.** The check runs before each push, and before each Acceptor after the
  workspace branch is fetched into Core's repository (also on a branch with an open
  PR, which is not pushed before Accept). Before an Acceptor, the working tree
  must also match that head on every protected path (`workingTreeChanges`). Core
  reads the head's protected entries from its own repository (`git ls-tree`) and
  compares them with the files and links on disk by blob hash. Each entry must be
  reached through real directories. No other file may sit on or below a protected
  path, or in place of a parent of one. The workspace's index and Git config take
  no part, so an ignored file, or an edit hidden by `--skip-worktree`,
  `--assume-unchanged` or an fsmonitor hook, also stops the run. No diff or status
  shows these, but rulesync and the Acceptor would read them. The executable bit
  is not compared.
- **Failure.** `STAGE_PROTECTED_PATH` lists the paths in two groups. Paths changed
  on the branch belong to a separately authorized maintenance route and must be
  removed from the branch. Paths only behind the base mean the branch must be
  updated from the base (rebased onto `origin/<base>`). The error takes the
  ordinary failure path: `pending` and the marked `pending` comment with the code
  and message. It is not a temporary code. Pushes of earlier clean heads stand. A
  branch pushed before this check existed is refused the same way on its next run.

### Next action

The file is written as a new file that then replaces whatever is at the path, so a
link planted there is not followed. When a stage is already failing, a failed write is
only logged, and the job reports the stage's own error.

With `NIBFIN_NEXT_FILE` set, the stage writes `{ "stage": …, "reason": …,
"progressed": … }` there for #673 and #674 (a push counts as progress):
`{ "stage": "review", "reason": null }` when the snapshot after the PR
derives `review`; `{ "stage": "deliver", "reason": "conflict" }` when it derives
`conflict`; `{ "stage": "shape", "reason": null }` after a Writer
`shape-wrong`, on the redo that removes `shaped` for a pending report (any reason),
and on an ineligible start at `shape` with an unresolved `shape-wrong` report (a
redo after a crash before the next action); `{ "stage": "review", "reason": null }`
when the run ends ineligible (at start or at any re-check, including the one after
`shape-wrong`) at `review` with a review comment for the current head whose
`Reviewed Shape` is missing or not current (no CI event follows); and both `null`
when the run ends ineligible otherwise, blocked, Pending, or waiting for CI events.

Results:

- Writer: `{ outcome: "done", replies? }`, `{ outcome: "shape-wrong", reason }` or
  `{ outcome: "blocked", reason }`; `reason` is a non-empty string.
- Acceptor: `{ outcome: "pass" }`, `{ outcome: "defects", defects }` or
  `{ outcome: "blocked", reason }`.

## Review stage

`runReviewStage(context, client, deps?)` acts on the derived stage. Under after-merge
verification (Proposal R3.60) the reviewer gets a "Delivery mode" section instead of
the head's CI (a missing or failed check is no problem and no reason to wait), and
`awaiting-cd` and `cd-failed` never occur:

| Derived stage                       | Action                                    |
| ----------------------------------- | ----------------------------------------- |
| `review`                            | Review the pinned head; send problems     |
|                                     | back or merge (below)                     |
| `awaiting-cd`                       | Log the reason (and the Issue it waits    |
|                                     | on); next action none                     |
| `cd-failed`                         | Next `{ "deliver", "cd-failure" }`        |
| `conflict`                          | Next `{ "deliver", "conflict" }`          |
| `done`                              | Closing comment, `delivered`, close, wake |
| Closed, `delivered` and the actor's | Wake only (a redo after a crash)          |
| `delivered` comment                 |                                           |
| Anything else                       | Log the stage; next action none           |

### Finish stage

`runFinishStage(context, client, deps?)` (`nibfin run --stage finish --repo
<owner>/<repo> --issue <n>`, #755) runs the review stage's steps that need no agent:
the merge of a head whose passing review an `approval-wait` comment records, the
review fix from a writer's request for changes on that head or from unresolved
review threads, `done` and the
wake-only redo. `readFinishContext(args, env)` accepts no `--provider`, `--model` or
`--reason` and reads only `NIBFIN_GITHUB_TOKEN`, `NIBFIN_NEXT_FILE` and the job's
variables (see Worker job), so the job needs no login volume, workspace or tool cache.
A head that still needs the reviewer is never reviewed here: the run writes next
`{ "stage": "review", "reason": null }` and the route dispatches the review stage.

### Review

1. **Pin.** With a pending `shape-wrong` report the run neither reviews nor merges:
   next `{ "deliver", null }`, whose start removes `shaped`. Otherwise the head `H`
   of the open PR is pinned, and the PR is read once (`GET /pulls/{n}`), which starts
   GitHub's mergeability computation early so the merge after the review usually
   finds it done (#674). If the actor's marked `review` comment on the PR
   already records `H` (`Reviewed head: H`) and the current Shape version
   (`Reviewed Shape: <v>`, read here), the run asks for the `review` fix again
   without reviewing while the comment still asks for it (see
   [Review threads](#review-threads); a settled one is passed over); a comment without a current `Reviewed Shape` line is stale and
   the head is reviewed again. Otherwise, when the actor's marked `approval-wait`
   comment on the PR records `H` and the current Shape version (a passing review,
   see Merge step 2), the head is not reviewed again: a writer's `CHANGES_REQUESTED`
   review on `H` (the newest) becomes the marked `review` comment for `H` and that
   Shape version (the review's author in backticks without `@`, its URL, its text and
   its inline comments as `path:line`, URL and body; when a thread of that review is a
   finding, all findings are listed too) and asks for the `review` fix; a request
   its threads answer does not count;
   anything else goes straight to the merge, which re-checks everything. A wait
   comment for another head or Shape version is stale.
2. **Checkout.** Unresolved review threads that are findings go back to Deliver
   first, without a reviewer run. Otherwise Core fetches `H` (by SHA) and the base into its own bare repository
   outside the workspace, with the token in that one child's environment as for
   Deliver's pushes, brings both into the workspace and checks `H` out detached.
3. **Reviewer** (read-only, `shape` skill, role `PR review`, a fresh run) gets the
   current Issue, the approved Shape, where to read the product authority (the base
   branch's version, since the PR may change it), the PR diff against the merge base
   with `origin/<base>`, and the CI of `H`: the required checks and results, or all
   checks on `H` when the base requires none (R3.57). Nothing else;
   never the token. Its `reviewedHead` must be `H`, else `STAGE_RESULT_INVALID`.
4. **Re-read.** When the Issue is no longer at `review` on the same PR at `H`, the run
   stops without writing.
5. **Verdict.** `problems` writes the marked `review` comment on the PR
   (`Reviewed head: H`, `Reviewed Shape: <v>` with the version read together with
   the Shape text the reviewer got, then the problems as written) and asks for the
   `review` fix. Its body changes whenever the version does.
   `blocked` writes the marked `review-blocked` comment on the Issue and stops with
   `STAGE_BLOCKED`. The reviewer's `notes` (such as a comparison it skipped) are
   appended to the problems or the blocked reason; on `clean` they go to the Job log
   only. `clean` goes to the merge. A clean result never writes a `review`
   comment; a merge that waits for approvals records it in the `approval-wait`
   comment.

### Review threads

Unresolved review threads are review findings, in both delivery modes. Only counted
comments take part in any rule: the actor's and those of write-capable accounts and
App bots. A thread is **answered** when its last counted comment is the actor's
marked `thread-reply` (it only needs resolving). It is a **finding** when it is
unresolved, not answered and has a counted comment from somebody else. A writer's
request for changes is answered when at least one thread of that review carries the
actor's reply and none of its threads is a finding.

A send-back for threads adds `Review threads: <ids>` to the header of the `review`
comment: the id of the last counted comment of each finding. A current comment
without that line always asks for its fix. One with it does while a listed comment
is still the last counted comment of a finding; otherwise it is settled and the
route goes on to the approval wait or Review. Only the header, the lines before the
first blank one, is read. The comment is written only by a send-back, so its
versions still count the review rounds.

Core never dismisses code scanning alerts.

### Merge

GitHub enforces the repository's own rules; Core imposes nothing the repository does
not configure.

1. Re-reads the snapshot: the Issue must still derive `review` on the same PR at `H`
   (so `pause`, closing and new pushes stop the merge). A pending `shape-wrong`
   report stops it with next `{ "deliver", null }`; nothing is merged or written.
2. Reads the PR: it must be open at `H`. Then it reads the review threads, resolves
   the answered ones, and sends findings back to Deliver as a `review` comment,
   before any mergeability, approval or `blocked` handling. After a resolve the PR is
   read again, so an old `blocked` state is not acted on. `mergeable: null` or `mergeable_state:
unknown` stops with no next action (GitHub is still computing).
   `dirty` (a real conflict) writes the `review` comment "Rebase onto `<base>` and
   resolve conflicts: …" for `H` and the reviewed Shape version, and asks for the
   `review` fix. `behind` alone (no conflict) goes on to the merge; a repository
   that requires up-to-date branches then answers 405 (step 4). `blocked` waits for
   approvals (#725) when a ruleset `pull_request` rule of the base applies and either
   the approvals of writers (reviewers whose collaborator permission is `admin` or
   `write`; a 404 is no access) are below the largest required count, or a writer's
   latest review requests changes on any head (GitHub then needs that writer's
   approval). It upserts the marked `approval-wait` comment on the PR
   (`Reviewed head: H`, `Reviewed Shape: <v>`, that the Shape review
   passed, the requirement and the writers' approvals, each writer whose requested
   changes stand, the requested reviewers and teams; logins in backticks without
   `@`) and ends with next action none; no `pending`. A submitted review wakes the
   Issue (#726). Any other `blocked` writes `review-blocked` naming the readable
   unmet ruleset requirements (approvals against the current count, code owner
   review, last push approval, and resolved threads while unresolved ones remain,
   with their links), or saying that classic protection
   is not readable. Unreadable rules, reviews or permissions fail
   (`GITHUB_READ_FAILED`).
   Under after-merge verification the pre-merge recheck (below) runs here, once the
   PR is neither `dirty` nor `blocked`.
3. Chooses the first of rebase, squash and merge commit that the repository settings
   and every applying ruleset `pull_request` rule allow (no merge commit under
   `required_linear_history`). No method, or an unknown setting, is `review-blocked`.
4. Right before each attempt it reads the base head (`GET …/git/ref/heads/<base>`,
   fresh); a failed read leads to `pending` with nothing merged. Merges with
   `sha: H` and the method chosen once. A failed attempt (`head-changed`
   409, `not-mergeable` 405, any other rejection, an unknown outcome whose re-read
   does not show the merge) is re-sent up to 3 times (#748, Proposal R4.37–R4.38).
   Before each re-send it waits (`retryDelay`: a rate limit the time GitHub states,
   otherwise 1, 4, 9 s), logs `Merging <url> again (retry <k> of 3): <cause>;
waiting <s> s` (`<cause>` is the kind only: `HTTP 405`, `HTTP 409`, another
   status, a rate-limit kind or `no response`, never GitHub's message), then repeats steps 1 and 2's re-check: the Issue must still derive
   `review` on the same PR at `H` (`pause`, closing, an Issue edit, a new push or a
   merge that landed meanwhile stops with no next action), no pending `shape-wrong`
   report (otherwise next `{ "deliver", null }`), and the PR open at `H`. A real
   conflict goes to Deliver at once, with no more attempts: `dirty` writes the
   rebase `review` comment, and `mergeable: false` makes the stage `conflict`, which
   the route sends to Deliver. Anything else (`behind`, `blocked`, still computing,
   `clean`) is re-sent; GitHub decides. When the third retry fails too, it logs
   `Merging <url>: <cause>; not retrying after 3 retries`, and the last attempt's
   outcome is then routed once: `head-changed` (409, or a 405 saying the head was modified) stops with no
   next action. A rejection naming the workflows permission is `review-blocked`
   naming it. Any other 405 re-reads the PR: a head that moved or a PR no longer
   open stops with no next action, `mergeable: false` or `dirty` goes back to
   Deliver as a rebase, `behind` (the repository requires up-to-date branches) is
   `review-blocked` explaining that setting, a mergeability still being computed is
   `review-blocked` saying so, and any other state is `review-blocked` with GitHub's
   message. Any other error (`GITHUB_WRITE_REJECTED`, `GITHUB_WRITE_UNCONFIRMED`) is
   thrown and leads to `pending`.
5. Under after-merge verification every successful merge goes on in the same run to
   `continueMerged`, which closes the Issue, since no push wake follows up; so does a
   re-check that finds the PR merged meanwhile. A merge GitHub refuses is handled as
   above in both modes. In the traditional mode,
   after the merge the next action is none: CD events continue the Issue. When
   GitHub answers with a merge commit equal to the base head read right before the
   attempt, the base did not move (a same-content PR merged first, #771): no push,
   so no CD event, follows. The run logs it and goes on at once with a fresh
   snapshot (`continueMerged`): `awaiting-cd` waits (the CD completion wakes the
   Issue through route by SHA), `cd-failed` asks for `{ "deliver", "cd-failure" }`,
   `done` closes the Issue (below), and any other stage (`pause`, a manual close)
   stops with no next action. The review stage's own `awaiting-cd`, `cd-failed` and
   `done` cases use the same rule (`settleMerged`).

### Pre-merge recheck

Under after-merge verification, when `.nibfin/settings.json` on the base declares
`checks` (Proposal R3.59, R7.23), `review-checks.ts` verifies the combined tree before
the first merge attempt; without `checks`, and in the traditional mode, nothing here
runs.

1. Core fetches the base and `H` through a new bare repository and removes it before
   any repository command runs. The commands and `tools` are those of the settings at
   the fetched base commit `B`, never the PR's.
2. `H` is rebased onto `B` in the workspace, never pushed. A failed rebase is aborted
   and sent back like a `dirty` PR.
3. Each command runs in order at the repository root with `/bin/sh -c`, the `tools` on
   `PATH` and the allowlisted variables (no token), even after one fails. Its output
   goes redacted to the Job log. The checkout starts without installed dependencies.
4. After a failure the same commands run on `B` alone. When every command that failed
   on the rebased head fails there too, the merge goes on and both results are in the
   log. Otherwise the `review` comment lists the failing commands with the end of
   their output and asks for the `review` fix.
5. Merge steps 1 and 2 are repeated after the commands. If the base head then differs
   from `B`, the recheck runs once more against it; later moves and merge retries do
   not run it again.

A finish Job runs no repository command: when `checks` are declared it writes next
`{ "stage": "review", "reason": null }`.

### Closing

At `done` the stage writes the marked `delivered` comment on the Issue, built only
from GitHub data. Under after-merge verification it holds only the first two items and
the last; the CI, CD and counts are the traditional mode's (Proposal R3.31):

- every pull request of the Issue's branches, with its merge commit;
- under "Delivered", each merged PR's title (in a code span, so it mentions nobody),
  merge commit, files changed and lines added and removed (`GET …/pulls/{n}`);
- for each merged PR, the CI of its head under the base's current required checks:
  their results, or every check on the head when the base requires none (R3.57,
  "no checks" when it has none);
- the CD runs of each merge, with conclusions and URLs, and when the Issue's red merge
  passed on a newer base head (`done.passedOn`, #772), a line "CD passed on newer
  `<base>` `<sha>`" with that head's runs;
- counts: CD-fix PRs (`-cd-<k>` branches), CI-fix rounds (distinct commits with a
  failed check of that CI among each PR's current commits and the commits of every
  head it had right before a force push, such as a rebase; a replaced head GitHub
  no longer has is logged and not counted) and review rounds (the versions of each
  PR's marked `review` comment from `userContentEdits`, 0 without one);
- the Token usage section as the `usage` comment stands then (see Token usage); the
  finish stage reads the same comment.

Then it re-reads the snapshot and closes only when the Issue still derives `done`
with the same CD run ids and conclusions (those of `passedOn` included); otherwise (a late run, `pause`, …) it stops
with no next action and the next run rewrites the comment. `closeDelivered` adds
`delivered` and closes the Issue as completed.

### A red `main` (#772)

`awaiting-cd` has three more reasons for a red merge `M` on a base that was already
red (see `src/github/README.md`): `previous-cd-pending` (the push before M still runs
CD), `previous-cd-red` (that push is red and its open Issue, named by `waitingOn`, has
not merged a fix) and `previous-fix-cd-pending` (that Issue's fix has no complete CD on
a newer head yet). Only the Issue whose merge made `main` red gets `cd-failed`; the
others wait without `pending` or a comment, and the route wakes them (`cdWaiters`,
`src/route/README.md`). A waiting Issue whose `main` passes for its merge finishes as
`done`; one whose predecessor's fix is red, or skipped a workflow that failed on its
merge, gets `cd-failed` and fixes from the latest base.

### Wake

The stage reads the Issues this Issue blocks (any repository). Each one whose
snapshot derives `scope`, `shape` or a delivery stage goes into `wake`; every other one is
logged with its reason (`blocked by <remaining blockers>`, `no-assignee`, `paused`,
`closed`, or unreadable with the read error) and is never woken. Reading a
downstream snapshot needs the same reads as the Issue's own (see Job context); a
downstream repository the token does not cover is logged as unreadable.

### Next action

`{ "stage": "shape" | "deliver" | "review" | null, "reason": …, "wake"?: [{ "repo":
"<owner>/<repo>", "issue": <n> }] }`: `{ "deliver", "review" }` after problems or a
rebase request (also instead of reusing a review comment whose `Reviewed Shape` is
not current: the head is reviewed again first), `{ "deliver", null }` at `review`
with a pending `shape-wrong` report (instead of reviewing or merging), `{
"deliver", "review" }` for a writer's request for changes on a head whose
`approval-wait` comment is current,
`{ "deliver", "cd-failure" }` at `cd-failed`, `{ "deliver", "conflict" }` at
`conflict`, `wake` after the close (also on the redo), and `null` otherwise,
including a wait for approvals and every failure. `"progressed": true` also when the re-read before writing
or merging finds another stage, PR or head than the one pinned.

Result: `{ outcome: "clean" | "problems" | "blocked", reviewedHead, problems?,
reason?, notes? }`; `problems` is a non-empty list of non-empty strings, `reason` a
non-empty string, `notes` a list of non-empty strings, read as empty when absent.

## Shape reported wrong

When the Deliver Writer finds the approved Shape in conflict with the current Issue
or the product authority, the Issue goes back to the Shape stage with the reason
(#686). Branches, commits and PRs stay; pushed work is the next Deliver run's
starting point. Merged work is not revisited: after a rewrite, `awaiting-cd` and
`done` continue as usual, and a CD fix fixes the cited CD failure under the current
Shape.

- **Shape version** `<shape comment id>.<versions>`, where the versions are the
  comment's `userContentEdits` count read in the same GraphQL query as the Shape
  text (`readCurrentShape`). It changes exactly when the Shape body is rewritten or
  the comment recreated; nothing is stored locally and every check reads it from
  GitHub (within a Job, once between writes, agent runs and pushes; #689).
  That the count grows only on body edits and is current right after a write is an
  assumption shared with the review-round count of #673 (GraphQL documents
  `userContentEdits` only as "a list of edits"); the Shape stage's write check
  guards it.
- **Report.** The marked `shape-wrong` Issue comment: `The approved Shape is wrong
(Writer).`, `Shape version: <v>` (the version the Writer was given), then the
  reason. It is _pending_ while unresolved and for the current version,
  _unresolved_ until it starts with `Resolved:`, and _active_ while unresolved or
  resolved by the current version (`Rewritten as Shape version: <v>`). A missing or
  malformed version line, or no Shape comment, makes it neither pending nor active
  (logged). On publication an active report is (re)written as `Resolved: a
rewritten Shape was approved and written.`, `Rewritten as Shape version: <new v>`,
  then the original lines; this happens before `shaped` is added, so a rewrite
  with unchanged text never leaves a pending report next to `shaped`.
- **Prompts.** After a rewrite the Writer and the Acceptor get the same inputs as
  always (the current Issue and the current Shape); the Writer's reason never
  reaches the Acceptor.
- **Reviews.** A `review` comment counts (Deliver `review` eligibility, review-stage
  reuse) only when it records both the current head and the current Shape version.
  Comments written before #686 have no `Reviewed Shape` line, so each in-flight PR
  is reviewed once more.

The next actions of this flow, all stages together:

- Deliver: `{ "shape", null }` after a Writer `shape-wrong` (report written,
  `shaped` removed), on a start at a delivery stage with a pending report (redo),
  and on an ineligible start at `shape` with an unresolved report; `null` when the
  Writer returns `shape-wrong` but the re-check finds the Issue ineligible (or
  `{ "review", null }` for a stale review, as above).
- Shape: `shapeNextAction` after a rewrite, and at a delivery stage with a report
  resolved by the current version (redo); `{ "deliver", null }` at a delivery stage
  with a pending report; `null` on any other exit (a first Shape, failures).
- Review: `{ "deliver", null }` at `review` with a pending report.

`shapeNextAction` maps the stage derived after `shaped` is back: `deliver` on the
delivery branch → `{ "deliver", null }`; `deliver` on a CD fix branch →
`{ "deliver", "cd-failure" }` (under after-merge verification `{ "deliver", null }`:
a fix branch left from the traditional mode has no CD to fix); `ci-failed` → `{ "deliver", "ci-failure" }`;
`conflict` → `{ "deliver", "conflict" }`;
`review` → `{ "review", null }`; `cd-failed` → `{ "deliver", "cd-failure" }`; `done`
→ `{ "review", null }` (closure); `awaiting-cd` and anything else → `null` (CD
events follow). A Shape run at a delivery stage outside this flow re-emits the same
delivery next action at most, which the delivery stages' own eligibility and Writer
guard make idempotent.

Tests use a fake GitHub API, fake agent runs and a fake configuration; only `git`
runs for real, in repositories under the ignored `.test-tmp/`, with a local bare
repository as the remote.
