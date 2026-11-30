# `src/route`

Decides from GitHub state what runs next for an Issue, and dispatches it to the
execution repository (#674). GitHub events only wake an Issue; this module is the one
authority for "what runs next".

## Route

`readRoute(client, repo, issue, log)` derives `route`, `{ stage, reason, assignees } | null`,
from the snapshot, composing the stages' own rules:

1. derived `scope` (an open `request` without `scope`, #734) → `scope`; derived
   `shape` → `shape`;
2. a delivery stage with a pending choice on a repair record (`readChoice`, see
   "Chosen option" in `src/stages`, #779) → `shape`, which applies it first; a
   delivery stage with a pending `shape-wrong` report (`readPendingReport`) →
   `deliver` (its start removes `shaped`);
3. `review` whose PR has a current review comment (`currentReview(...)?.current ===
true`; a stale one falls to rule 4) → `deliver review`; `review` whose PR has a
   current `approval-wait` comment that still waits (`readApprovalWait(...)?.kind
=== "waiting"`: writers' approvals missing or a writer's older request for
   changes standing) → `null` until a submitted review wakes the Issue (#725,
   #726); approvals met or changes requested on the head → `finish` (#755);
4. any other delivery stage → `shapeNextAction(stage, issue)` (`done` → `finish`,
   `conflict` → `deliver conflict`, `awaiting-*` → `null`);
5. closed as delivered (`closedAsDelivered`: Closed + `delivered`, whoever closed
   it, also by hand without Nibfin's closing comment, R4.11) → `finish` (wake-only
   redo, R4.29, R5.74);
6. anything else (paused, `pending`, neither `scope` nor `request`, blocked, no
   Assignee) → `null`.

`readRoute` also gives `repair`: for an Issue that derives `ineligible (pending)`,
its repair need (`readRepairNeed`, see "Repair stage" in `src/stages`), else `null`.
`continueAfterStage` ignores it. `nibfin route --issue` runs `runRepair` when the
route is `null` and `repair` is not; when it removes `pending`, the command reads the
route again and dispatches it through `dispatchStage` (`rerouteIssue`, the one
re-dispatch, R4.42). A stop the code cannot decide is handed to the repair agent: the
route plans the `repair` dispatch with `state.assignees` (`RouteState` carries the
Issue's Assignees for that) before it writes any record (see "Repair agent" in
`src/stages`). A failure inside the repair stage sets `pending` with
``- Stage: `repair` `` (R4.50); any other failure takes the usual path. `--sha` and `--branch` are unchanged: their
route run per Issue does the repair.

`assignees` holds all the Issue's Assignees (`{ id, login }`, GitHub's order); without
one the route is `null`. Several Assignees route like one: `dispatchStage` chooses
among them (#739), and all are asked for consent.
`readRoute` also says whether the Issue is open. The actor (for marked comments) is
the token's account, read once with `GET /user`.

The stages keep writing their next actions; only their `wake` lists are dispatched.
For every documented non-null next action, the route on the resulting state asks for
the same run, except two cases that end the same way: a Deliver `review` fix with no
new head, and a Shape rewrite with unchanged text and head (the route gives
`deliver review` where the stage wrote `review`). `route.test.ts` holds that table.

`routeEvent(client, repo, target)` maps an event to its Issues, without repeats:
`{ issue }` as is, `{ branch }` through `issueOfBranch`
(`nibfin/issue-<n>[-cd-<k>]`), and `{ sha }` through every open or merged pull
request of `GET /commits/{sha}/pulls` whose head is such a branch, then every merged
pull request whose `merge_commit_sha` is the commit (`readPullRequestsMergedAt`).
GitHub associates a commit only with the pull request that introduced it, so a
second pull request that merged to the same commit without moving the base is found
only the second way (#771): `GET …/git/commits/{sha}` gives the commit's committer
date, and `GET …/pulls?state=closed&sort=updated&direction=desc&per_page=100` is
read page by page up to the first page holding a pull request updated before that
date. Anything else belongs to no Issue. `routeEvent` and `RouteTarget` live in
`event-issues.ts`, which imports only `src/github`, so the Action can use them;
`route.ts` and the barrel re-export them.

## Wake

`wake.ts` is the job of `nibfin-events.yml` and of the user `nibfin-issue.yml`, run by
the Action's `wake` command (see `src/action/README.md`, #776). Events only wake an
Issue (R4.35).

`wakeOf(eventName, payload, repo, executionRepo)` decides from the event payload
alone, before any token is used. Its payload rules live in `wake-target.ts`
(`wakeTargetOf`), which imports no Node or GitHub client code so the Nibfin Worker
(`src/worker`) applies the same rules. The order:

1. every event but `pull_request_review` first needs `NIBFIN_EXECUTION_REPO`;
2. `issues`: the Issue needs `scope` or `request`; a `labeled` or `unlabeled`
   `shaped` or `delivered` wakes nothing (any other label change, such as re-adding a
   flow label or removing `pause`, and `assigned`/`unassigned` wake), except a
   `labeled delivered` on an Issue whose payload state is not `open`: a person closed
   it and marked it delivered afterwards. Nibfin adds `delivered` while the Issue is
   still open, so its own label add stays filtered; target
   `{ issue }`, if the sender has admin or write permission;
3. `pull_request_review`: a `nibfin/issue-*` head of the same repository, then
   `NIBFIN_EXECUTION_REPO`; target `{ branch }`, if the reviewer has admin or write
   permission. A review on a fork pull request is skipped before the (then empty)
   token is read;
4. `workflow_run`: from `pull_request`, a `nibfin/issue-*` head branch of the same
   repository, target `{ branch }`; a run that fails that check is not routed (never
   by its commit); from anything else, `{ sha: head_sha }`;
5. `check_suite`: not of the `github-actions` app and with a head branch,
   `{ branch }`;
6. `status`: `{ sha }`; `push`: only to the default branch, `{ sha: after }`;
7. any other event is not routed.

A missing or invalid `NIBFIN_EXECUTION_REPO`, or a payload without a field its event
always has, is `STAGE_INPUT_INVALID`: the run fails with that line and no Issue gets
`pending`.

`runWake` logs a skipped event and returns without connecting. Otherwise it connects,
checks the writer (`hasWritePermission`; without write access the event is not
routed) and dispatches with `dispatchRoute` to the execution repository. When the
permission read or the dispatch fails, the Issues of the target (`routeEvent`) each
go through `askPersonOnce` with the failure itself: its own code, and the temporary
note exactly when `pendingBody` gives it. An Issue whose `pending` stands is left as
it is. Then the failure is thrown on and the run fails. A target of no Issue, or one
whose Issues cannot be read, gets no `pending`; the failed run is the record.

## Dispatch

Core dispatches `nibfin-shared-runner.yml` of the execution repository
(`NIBFIN_RUN_REPO`) on its default branch with `return_run_details`, and logs the run
URL. A dispatch cannot be confirmed by a re-read: no response or a 5xx is
`GITHUB_WRITE_UNCONFIRMED`, any other failure `GITHUB_WRITE_REJECTED`.

- `dispatchRoute(scope, repo, target)`: inputs `stage: route`, `repo` and the target:
  `issue` for `{ issue }`; `sha` or `branch` for `{ sha }` or `{ branch }`, each also
  as `ref`, logged as the run the shared runner names
  `Nibfin · <owner>/<repo>@<ref> · route`. Never deduplicated, so no wake is lost.
  Core's own callers (`continueAfterStage`, `cdWaiters`, `nibfin route --sha` and
  `--branch`) pass `{ issue }`.
- `dispatchStage`: inputs `stage`, `repo`, `issue`, `reason` (empty for none) and
  `assignee`, the chosen Assignee's user id. It is `planDispatch` followed by
  `dispatchPlanned` when the plan is `ready`, and returns whether it dispatched; its
  results, writes and logs are those of the steps below. `planDispatch` first lists the execution
  repository's self-hosted runners (`readRunners`, all pages; the token needs admin
  there) and `chooseAssignee` goes through `route.assignees` in GitHub's order
  (#739): the first Assignee with an online runner labelled `runnerLabel(id)` =
  `nibfin-<user id>` (a busy runner is online); otherwise the first with any such
  runner (the Job queues until one is online). Labels compare case-insensitively and
  exactly (`nibfin-<id>-<provider>` and `nibfin-<id>0` do not match). The log names
  the chosen user id and whether its runner is online. Without any match the Issue is
  an ordinary assignment: nothing more is read and nothing is dispatched, labelled or
  commented; the log names the Issue, the Assignees' user ids and the label form,
  never runner names. A runner gaining the label later starts nothing by itself; the
  next Issue event routes it. Then it lists the execution repository's runs that have not started
  (`requested`, `waiting`, `pending`, `queued`; one request each) and skips when one
  other than this run is titled exactly `Nibfin · <owner>/<repo>#<n> · <stage>`: a
  waiting run keeps its runner label and reads GitHub when it starts, even if another
  Assignee would now be chosen. `in_progress` runs never cause a skip.
- Consent (#721, `askForConsent`): after those two checks and before dispatching,
  `dispatchStage` reads the execution repository's owner id (`readRepoOwnerId`).
  Every Assignee in `route.assignees` other than the owner who has no Nibfin comment
  `consent-<user id>` on the Issue (`findMarkedComment`; other authors never count)
  is unasked. With any unasked, it adds `pause` (confirmed by the read-back labels,
  else `GITHUB_WRITE_UNCONFIRMED`), then writes one marked `consent-<user id>`
  comment per unasked Assignee in GitHub's order, mentioning them, and dispatches
  nothing. Removing `pause` is the go-ahead; the comment says this is a consent step,
  not a security control. Each Assignee is asked once per Issue. The check comes after
  the waiting-run skip, so a queued run is never paused under itself; reassignment
  during a queued or running run is not detected, and the next dispatch follows the
  Assignees then.
- `planDispatch(scope, repo, issue, target)` (#778) runs those checks in that order
  and returns `none` (no runner of any Assignee), `waiting` (with the run id),
  `consent` (`pause` and the comments were written) or `ready` (with the chosen
  Assignee); it never dispatches. `dispatchPlanned` dispatches a `ready` plan.
  `target.stage` may also be `repair`: `repairDispatcher` gives the repair stage
  (`runRepair`) the plan and dispatch of `stage: repair` with the Issue's Assignees,
  and `waitingRun`, the id of a not-started run titled
  `Nibfin · <owner>/<repo>#<n> · repair` (`findWaitingRun`), for lost-Job detection.
- `rerouteIssue`: after the repair stage removed `pending` (in the route Job or the
  repair Job), reads the route again and dispatches it through `dispatchStage`, or
  logs that nothing runs.

## Commands

`nibfin route --repo <owner>/<repo> (--issue <n> | --sha <sha> | --branch <b>)`
reads `NIBFIN_GITHUB_TOKEN`, `NIBFIN_RUN_REPO` and optionally `NIBFIN_RUN_ID` from
the environment.

- `--issue`: dispatches the Issue's route result (deduplicated), or logs why nothing
  runs. When the Issue is closed (any reason or label, since a closed Issue derives
  `closed` first), it first deletes the Issue's branches whose ref exists
  (`deleteIssueBranches`: `nibfin/issue-<n>` and every probed
  `nibfin/issue-<n>-cd-<k>`, #700). A close wakes the route through the `closed`
  Issue event; a delete failure sets `pending` and nothing is dispatched in that run.
  A merged pull request keeps its branch while the Issue is open.
- A blocker that can never clear (`undelivered.ts`, Proposal R4.6, R3.32): only
  Closed + `delivered` clears a blocker (R4.11), so when an open Issue's route is
  `null` with `ineligible (blocked)` and at least one blocker is closed without
  `delivered` (`undeliveredBlockers`), `stopUndelivered` sets `pending` through
  `requestPerson` with the code `STAGE_BLOCKER_UNDELIVERED`. Its message names every
  such blocker by URL and asks a person to remove that Blocked by, or replace it with
  the Issue that delivers the work, then remove `pending`. The code is not temporary:
  the repair stage hands it to the repair agent. An Issue without an Assignee, or none
  of whose Assignees has a Nibfin runner (`chooseAssignee`, R4.22), is only logged.
  An Issue that already has `pending` derives `pending`, not `blocked`, so the stop
  is written once; removing `pending` without a fix stops it again on its next route.
  A write failure takes the usual `askPerson` path.
- A close without delivery: when a closed Issue's route is `null` (not closed as
  delivered), `wakeBlocked` reads the Issues it blocks (`readBlocking`) and
  dispatches a route run for each open one, in its own repository (R4.30). Each then
  decides in its own concurrency group, which is where `stopUndelivered` runs. Only a
  close that gets a route run (an Issue with `scope` or `request`) wakes them; the
  Issues blocked by any other Issue get `pending` at their next route, or when another
  of their blockers is delivered (the stages' `wakeDownstream` also wakes an Issue
  whose remaining blockers include one closed without `delivered`). A failed read sets
  `pending` on the closed Issue.
- `--sha` / `--branch`: dispatches one route run for each mapped Issue in turn, so
  every stage decision for an Issue happens inside that Issue's concurrency group. A
  failed dispatch sets `pending` on that Issue only; the other Issues are still
  dispatched and the command exits 1. Nothing for an unrelated commit or branch; a
  failed read while mapping fails the run before any Issue is known, without
  `pending`.
- Waiters on a red `main` (#772): after `--sha <X>` (whether X maps to an Issue or
  not), and after a closed Issue's own route with its newest merge as X (when it has
  one), `cdWaiters` runs. It reads the default branch and X's CD and stops unless that
  CD is complete (Nibfin's push run present, no run pending): the completion event of
  that CD runs it later. It reads the push-head page (`readBaseHeads`) and stops when X
  is not on it. Candidates are the head just newer than X when its CD has a failure, and
  the heads older than X, walking back while their CD has a failure. Every Issue of a
  candidate (`issuesOfCommit`, the same mapping as `--sha`), when open, not one of X's
  own Issues (or the closed Issue) and not woken yet, gets one route run; every wake is
  logged. A woken Issue derives its own stage in its own concurrency group; a repeated
  wake is harmless. A failure in the `--sha` walk sets `pending` on X's first Issue,
  when X has one; in the closed-Issue walk, on the closed Issue.

After `nibfin run` exits 0 (`continueAfterStage`), Core reads the stage's next-action
file and dispatches a route for each `wake` target first. Its reads go to GitHub
fresh (`freshReads`), never to answers the stage read earlier in the Job (#689).
Then, only while the Issue is open, it dispatches the Issue's route result. When the
stage wrote `progressed: false` and the route asks for the same stage and reason again,
it stops
with `STAGE_NO_PROGRESS` instead (marked temporary after a review run: GitHub may
still be computing mergeability). A closed Issue's own route is never dispatched
after a stage, so closing cannot loop. After a Scope run only its wakes are
dispatched, never the request's own route: a Scope run ends by closing the request or
adding `pending` (Proposal R3.6, R3.8, R3.9), and the Issues it publishes continue
through `wake` (#734). Without `NIBFIN_NEXT_FILE` nothing is
dispatched.

## Worker route

Under the Worker route (`NIBFIN_JOB`, see `src/stages/README.md`) the scope is a
`WorkerScope`: every dispatch goes to the Worker through the job socket's
`POST /jobs {repo, issue, stage, reason?, assignee?}` (Proposal R4.32), and no
workflow is dispatched or run listed.

- `202` (queued or merged) is a dispatch. `200 ignored` (`ASSIGNEE_NOT_SERVED`: this
  Worker does not serve the Assignee) is an ordinary assignment, logged with nothing
  written (R4.22). `404 REPO_NOT_REGISTERED` (a downstream repository this Worker does
  not handle) is logged and skipped. Any other answer, `HOST_WAKE_OUT_OF_SCOPE`
  included, fails with that code (R1.14).
- `dispatchRoute` wakes only Issues; `nibfin route --sha` maps the commit to its
  Issues first. `planDispatch` takes only the first Assignee (R4.20) and reads no
  runners, waiting runs or consent: the Worker merges duplicate jobs (R4.36), and the
  stage's own job asks for consent when it starts. `repairDispatcher` never finds a
  waiting run. `stopUndelivered` writes only from the Issue's own job that names its
  first Assignee, which the Worker starts only on that user's hosts; any other job
  (a route job without an Assignee may run on any host) sends a `route` job naming
  the first Assignee, which the Worker ignores when it does not serve them (R4.22).
- `nibfin route` checks the job's writers before routing (R3.56): a job that is not
  `unconditional` needs one writer that is an App bot (`<slug>[bot]`, acting through
  its installation) or has admin or write permission; otherwise it logs "not routed"
  and exits 0 with nothing written. `runWake` accepts App bot senders the same way.
- CD has no Nibfin push workflow to read (R3.35). The commit job of a push to the
  default branch wakes each Issue whose newest merge is that commit with the reason
  `commit:<sha>`; the Issue's route passes it on to `finish`. A merge's push runs
  count as known once it has a push run or carries that signal, so an empty set
  closes as "no CD" only after an event on the merge commit (until then
  `awaiting-cd`, `push-pending`). Push heads for a red merge (#772) come from the
  repository's activity list (`GET /repos/{owner}/{repo}/activity`).

## Failures

Any failure of `nibfin run` or `nibfin route` once the Issue is known goes through
`requestPerson` (`src/stages/pending.ts`): the marked `pending` comment (the code and
message, the run URL from `NIBFIN_RUN_REPO`/`NIBFIN_RUN_ID`, the temporary note for
`GITHUB_READ_FAILED`, `GITHUB_WRITE_UNCONFIRMED`, `STAGE_GIT_FAILED`,
`TOOL_INSTALL_FAILED`, `AGENT_RUN_FAILED` and `STAGE_RESULT_INVALID`, the usage-limit
note with the reset time for `AGENT_USAGE_LIMIT`, and "remove the `pending` label to
continue") and the `pending` label, confirmed by the read-back
labels. `STAGE_WRITER_ACTIVE` is a wait, not a failure: another Writer runs and its
own post-stage route continues the Issue. `nibfin run` prints it and exits 0;
`nibfin route` never raises it. When the `pending` write fails too (GitHub
unreachable), the run's failure is the only record.

Tests use a fake GitHub API (`fake-runner.test.ts` adds the execution repository).
