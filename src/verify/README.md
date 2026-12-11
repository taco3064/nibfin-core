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
- the Worker, when it stops a host job of the line for a new merge
  (`src/worker/README.md`).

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

- A stage writes `dispatching`, adopts the oldest `workflow_dispatch` run of its
  workflow on the default branch created since that status, else dispatches
  (`return_run_details`), then records the run id. So a redone pass does not dispatch
  twice.
- The next stage starts only after the run concluded `success`. A description that is
  not understood starts again at the first stage.
- A stage fails when its run concludes anything else, or when the pass cannot start,
  confirm or read it. The request is filed first, then the `failure` status.
- A status write that fails, or a request that cannot be written, fails the job with
  that code. The target keeps its status, so the next wake continues the same round.
  A round belongs to no Issue, so the Worker's job record and the job log are then the
  only report. An invalid `.nibfin/settings.json` fails the job with `CONFIG_INVALID`.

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
- `failed` fails the round; the request names `job <id>`, whose log on the host holds
  the command's output (R4.59).
- `queued` on the head means the job left no result, as when the Worker stopped or
  dropped it, so the pass asks for it again. An interruption is never a failure.

Inside the job container, `nibfin verify-run --stage <stage>` reads `verify.<stage>.run`
from the checkout's `.nibfin/settings.json` (the only script that file may be a source of, R7.1),
installs its `tools` (R7.3) and runs the command with `/bin/sh -c` in the checkout. The
command gets no `NIBFIN_*` variable or token. Its exit code is the command's; a failure
before it, such as `CONFIG_INVALID` or `TOOL_INSTALL_FAILED`, exits 1.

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
- A run that had ended: a failure fails that round as usual; the success of the last
  stage verifies it; the success of an earlier stage writes `superseded`.
- A round that ended behind the head, passed or failed, is followed by the new one.

An interruption files no request and writes no failure status (R3.66). A `superseded`
commit is never verified, so the range of the next round includes its merges. Because
`superseded` is written before the cancel, a redone pass cancels a run still going and
never reports its end. A cancel that GitHub refuses or does not confirm is logged; the
new round starts anyway, and the old run's result counts for nothing. Only runs a round
recorded are cancelled, never a workflow's own `push` runs.

## The request

Titled `Verification failed: <stage> (<file>)`, or `(run)` for a command, it names the
stage, what happened, each stage run with its commit, the range since the previous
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
