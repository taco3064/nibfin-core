# `src/verify`

The verification line (Proposal R3.61–R3.69): after merges to the default branch of a
repository under after-merge verification, its declared `test`, `deploy` and `e2e`
stages run in that order. A stage is an existing workflow that GitHub runs, or, for
`test` and `e2e`, a command that a Nibfin station runs (R7.15). The line runs no agent and
uses no Provider login (R3.69).

## Command

`nibfin verify --repo <owner>/<repo>` is one pass of a `verify` job, as the App bot
with the job's installation token. A pass moves the round as far as it can and never
waits. It is woken by:

- `nibfin route --sha` for the default branch head of a repository that has a line
  (`src/route/README.md`), as after a new merge;
- a completed `workflow_dispatch` run on the default branch (`src/worker/README.md`);
- the Worker, when a host's job of a `run` stage is done (`src/worker/README.md`);
- the Worker, when it stops a host job of the line for a new merge or a passed limit, and
  when the time a pass asked it to wait for is over (`src/worker/README.md`).

## Which repositories have a line

`verificationLine` (`line.ts`) gives the declared stages in order. There is no round
under traditional delivery or without `verify`.

## Rounds

Everything is read from GitHub on every pass. The only record is the commit status
`Nibfin · verify` that the App bot wrote; statuses of other accounts never count.

The current round is on the newest commit, among the first 100 listed from the head,
that has such a status. A `pending` one is not over, even behind the head, unless it says
`superseded`, which starts a new round on the head. After any other state, a head that
is that commit needs nothing; a newer head starts a new round, as does a repository with
no status.

| Status | Description |
| --- | --- |
| `pending` | `<stage> <file>: dispatching`, then `<stage> <file>: run <id>` |
| `pending` | `<stage> <file>: superseded by <short sha>`, linking the run the round was left at |
| `success` | `verified: <stages>`, plus `(<stage> ran on <sha>)` for each stage that ran on another commit |
| `failure` | `<stage> <file> failed` |

Marks of a second execution and of a passed limit go directly before the colon, so an
image that does not know them still reads the stage and run id. Every description fits in
140 characters.

| Description | Meaning |
| --- | --- |
| `<stage> <file> (rerun): run <id>` | Run `<id>` was rerun; attempt 2 or later is expected |
| `<stage> <file> (restart): dispatching` | The first start failed and the stage is dispatched a second time |
| `<stage> <file> (restart): run <id>` | Run `<id>` was started by the second dispatch |
| `<stage> <file> (timeout): run <id>` | The first execution passed its limit and is being cancelled |
| `<stage> <file> (rerun, timeout): run <id>`, `(restart, timeout)` | The same for the second execution |
| `<stage> run (rerun): queued` | The `run` stage was asked for a second time |

- A stage writes `dispatching`, adopts the oldest `workflow_dispatch` run of its
  workflow on the default branch created since that status, else dispatches
  (`return_run_details`), then records the run id. So a redone pass does not dispatch
  twice.
- The next stage starts only after the run concluded `success`. A description that is
  not understood starts again at the first stage.
- An execution fails when its run concludes anything else, or when the pass cannot start,
  confirm or read it. The stage fails when its second execution does (see "A second
  execution"). The request is filed first, then the `failure` status.
- A status write that fails, or a request that cannot be written, fails the job with
  that code. The target keeps its status, so the next wake continues the same round.
  A round belongs to no Issue, so the Worker's job record and the job log are then the
  only report. An invalid `.nibfin/settings.json` fails the job with `CONFIG_INVALID`.

## A second execution

A stage that fails, cannot start or passes its limit is run once more (R3.66, R3.78).
There is no test of whether a failure looks temporary.

- **Attempt first.** Whenever a pass reads the recorded run, a status without `rerun` and
  an attempt of 2 or more writes `(rerun)` before anything else, so nothing of an older
  status is applied to the newer attempt. A rerun a person started counts as the second
  execution. A `(rerun)` status with attempt 1 is waited for; past the limit the rerun
  never started and the stage has failed twice.
- **Failed run.** The failed jobs of the same run are rerun. When GitHub refuses that and
  the run is still the completed first attempt, all its jobs are rerun once. An
  unconfirmed request is recorded as `(rerun)`.
- **Failed start.** The runs since the first `dispatching` status are looked up once
  more: one found is the first execution. Otherwise `(restart): dispatching` is written and
  the stage is dispatched again. A run created since that status is the second
  execution; an earlier one is the first. A run of the first dispatch that GitHub creates
  only after the second status, after a crash, cannot be told apart. When the runs cannot
  be listed, nothing is dispatched.
- **Unreadable run.** It is read once more, then rerun. An error after a stage passed is
  looked at once more; a second one ends the round.
- **`run` stage.** A failed job, or a refused request for the first one, leads to one more
  request. The stage has failed twice with two failed job ids, or when its newest `queued`
  status says `(rerun)` and a job or request fails.

## The limit of a stage

Each stage has a limit, 15 minutes unless `verify.<stage>.timeoutMinutes` says otherwise
(R3.79). No timer exists (R1.15): the Worker checks it while it handles another event, so
a repository without events is checked late and GitHub's own job limit remains.

- **Workflow stage.** The limit counts from the status that recorded the execution, so
  waiting for a GitHub runner counts. Before a dispatch or rerun, and whenever a pass
  leaves a run unfinished, the pass sends the minutes left to `POST /limit` on the job
  socket; a refusal is only logged. A run past its limit gets the `timeout` status and is
  cancelled, then cancelled by force when it still goes on 5 minutes later. A run that
  still ends with `success` counts as passed. `deploy` is limited too, also behind the
  head.
- **`run` stage.** The job carries `timeoutMinutes` and counts from its start. The Worker
  stops it and queues a pass whose reason is
  `timed-out:<stage>:<short sha>:<job id>`. When the status is still `queued`, that pass
  records `job <id> failed JOB_TIMED_OUT`; a result the host wrote first wins. A job
  whose result is already recorded is ignored, so a redone pass records no second failure.

## `run` stages

The pass asks the Worker for a job of the stage and target (`POST /jobs` with
`verifyStage`), then writes `queued`. The Worker runs it in a verification place, and the
host writes the result on the target (`src/host/README.md`, "Verification stage jobs").

| Status | Description |
| --- | --- |
| `pending` | `<stage> run: queued` |
| `pending` | `<stage> run: job <id> passed` |
| `pending` | `<stage> run: job <id> failed <code>`, with `(exit <n>)` for a command that failed |
| `pending` | `<stage> run: superseded by <short sha>` |
| `failure` | `<stage> run failed` |

- `passed` starts the next stage, or verifies the target after the last one.
- A second `failed` fails the round; the request names each `job <id>`, whose log on the
  host holds the command's output (R4.59).
- `queued` on the head means the job left no result, as when the Worker stopped or
  dropped it, so the pass asks for it again. An interruption is never a failure.

Inside the job container, `nibfin verify-run --stage <stage>` reads `verify.<stage>.run`
from the checkout's `.nibfin/settings.json` (the only script that file may be a source of, R7.1),
installs its `tools` (R7.3) and runs the command with `/bin/sh -c` in the checkout. The
command gets no `NIBFIN_*` variable or token. Its exit code is the command's; a failure
before it, such as `CONFIG_INVALID` or `TOOL_INSTALL_FAILED`, exits 1.

A verification job has no Claude login mounted, so it starts the command and the tool
installs as they are. Only agent jobs start them behind the cover over the login (see
`src/agent/README.md`).

## New merges

The line always ends on the newest head (R3.64, R3.65). A pass that finds the unfinished
round behind the head leaves it, and in the same pass starts the round on the head:

- A running `test` or `e2e`: `superseded` is written, then the run is cancelled. A
  `dispatching` stage is looked up first: a run found is recorded and treated the same,
  and a stage without one is not started.
- A `run` stage still `queued`: `superseded` is written. Nothing is cancelled, as the
  Worker already stopped or dropped its job. A result it already has counts like that of
  an ended run below.
- A running `deploy` is never cancelled: the pass ends, and the run's completion wakes
  the one that goes on. No `e2e` follows it.
- A run that had ended: a second failure fails that round as usual; the success of the
  last stage verifies it; the success of an earlier stage writes `superseded`.
- A first failure of `test` or `e2e` is not rerun, as the merge would interrupt it: the
  round is `superseded`. A first failure of `deploy` is rerun and waited for.
- A round that ended behind the head, passed or failed, is followed by the new one.

An interruption files no request and writes no failure status (R3.66). A `superseded`
commit is never verified, so the range of the next round includes its merges. Because
`superseded` is written before the cancel, a redone pass cancels a run still going and
never reports its end. A cancel that GitHub refuses or does not confirm is logged; the
new round starts anyway, and the old run's result counts for nothing. Only runs a round
recorded are cancelled, never a workflow's own `push` runs.

## The request

Titled `Verification failed: <stage> (<file>)`, or `(run)` for a command, it names the
stage, what happened, both executions of the stage (the run or job of each one that
exists, why one could not be started, and the limit that stopped one), each stage run
with its commit, the range since the previous
verified commit and the pull requests and Issues merged in it. It carries the hidden
marker
`<!-- nibfin:verify-<target sha> -->`.

1. A request the App bot created with this round's marker is completed (Assignee,
   then `request`); a marked comment of this round means nothing more is written.
2. Else the newest open `request` with that title gets a comment; its labels and
   Assignees stay.
3. Else a new Issue is created, assigned, then labelled `request`. An Issue with that
   title but without the label is left alone.

The Assignee is the first Assignee of the Issue merged last in the range, by merge time
(a later CD fix counts); when it has none, that of the Issue merged before it, and so
on. An Issue here is one whose `nibfin/issue-<n>` branch, or its CD fix, was merged. A
number that is a pull request, or that GitHub says does not exist, is skipped; any other
failure to read an Issue fails the job. When no Issue gives an Assignee, or the range
could not be read, it is the repository owner when that is a user, else nobody (the body
says so). Delivered Issues are only linked (R3.67).
