# `src/route`

Decides from GitHub state what runs next for an Issue, and dispatches it to the
execution repository (#674). GitHub events only wake an Issue; this module is the one
authority for "what runs next".

## Route

`routeIssue(client, repo, issue, log)` derives `{ stage, reason, assignee, assignees } | null`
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
alone, before any token is used, in this order:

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
4. `workflow_run` of the execution repository itself (compared without case) whose
   `workflow_run.path` is `.github/workflows/nibfin-shared-runner.yml`: the second
   line of defense for an Issue whose stage run ended without moving on (#815).
   Conclusion `success`, `neutral` or `skipped` is skipped; so is a missing `id` or
   `conclusion`, and a `display_title` that `parseStageRunTitle` does not accept
   (strictly `Nibfin · <owner>/<repo>#<n> · <stage>` with stage `route`, `scope`,
   `shape`, `deliver`, `review`, `finish` or `repair`): a run of a commit or branch
   (`@<ref>`), a check run (`· route after <id>`, so a failing check never wakes
   another one) and anything malformed. Otherwise target `{ issue, endedRun: id }` in
   the repository the title names, without a writer check (only writers can
   dispatch the shared runner, R1.5);
5. any other `workflow_run`: from `pull_request`, a `nibfin/issue-*` head branch of
   the same repository, target `{ branch }`; a run that fails that check is not
   routed (never by its commit); from anything else, `{ sha: head_sha }`;
6. `check_suite`: not of the `github-actions` app and with a head branch,
   `{ branch }`;
7. `status`: `{ sha }`; `push`: only to the default branch, `{ sha: after }`;
8. any other event is not routed.

A `wake` decision carries `repo`, the repository of its target: the event's own
repository, except for rule 4, whose Issue lies in the repository the run's title
names.

A missing or invalid `NIBFIN_EXECUTION_REPO`, or a payload without a field its event
always has, is `STAGE_INPUT_INVALID`: the run fails with that line and no Issue gets
`pending`.

`runWake` logs a skipped event and returns without connecting. Otherwise it connects,
checks the writer (`hasWritePermission`; without write access the event is not
routed) and dispatches with `dispatchRoute(scope, decision.repo, target)` to the
execution repository. When the permission read or the dispatch fails, the Issues of
the target (`routeEvent` in the event's repository) each go through `askPersonOnce`
with the failure itself: its own code, and the temporary note exactly when
`pendingBody` gives it. For rule 4 only the one Issue its title names is asked. An
Issue whose `pending` stands is left as it is. Then the failure is thrown on and the
run fails. A target of no Issue, or one whose Issues cannot be read, gets no
`pending`; the failed run is the record. The wake never writes anything else, also
for rule 4: the check route decides (see "Ended runs" below).

## Dispatch

Core dispatches `nibfin-shared-runner.yml` of the execution repository
(`NIBFIN_RUN_REPO`) on its default branch with `return_run_details`, and logs the run
URL. A dispatch cannot be confirmed by a re-read: no response or a 5xx is
`GITHUB_WRITE_UNCONFIRMED`, any other failure `GITHUB_WRITE_REJECTED`.

- `dispatchRoute(scope, repo, target)`: inputs `stage: route`, `repo` and the target:
  `issue` for `{ issue }`; `sha` or `branch` for `{ sha }` or `{ branch }`, each also
  as `ref`, logged as the run the shared runner names
  `Nibfin · <owner>/<repo>@<ref> · route`. `{ issue, endedRun }` (only the wake's
  rule 4) also sends `ended_run` and is logged as
  `Nibfin · <owner>/<repo>#<n> · route after <id>` (`endedRunRouteTitle`), a title no
  stage dispatch or waiting-run check uses. Never deduplicated, so no wake is lost.
  Core's own callers (`continueAfterStage`, `cdWaiters`, `nibfin route --sha` and
  `--branch`) pass `{ issue }` without `endedRun`.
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

`nibfin route --repo <owner>/<repo> (--issue <n> [--ended-run <id>] | --sha <sha> |
--branch <b>)` reads `NIBFIN_GITHUB_TOKEN`, `NIBFIN_RUN_REPO` and optionally
`NIBFIN_RUN_ID` from the environment.

- `--issue`: dispatches the Issue's route result (deduplicated), or logs why nothing
  runs. When the Issue is closed (any reason or label, since a closed Issue derives
  `closed` first), it first deletes the Issue's branches whose ref exists
  (`deleteIssueBranches`: `nibfin/issue-<n>` and every probed
  `nibfin/issue-<n>-cd-<k>`, #700). A close wakes the route through the `closed`
  Issue event; a delete failure sets `pending` and nothing is dispatched in that run.
  A merged pull request keeps its branch while the Issue is open. This per-Issue body
  (with `stopUndelivered` and `wakeBlocked` below) is `routeOneIssue`.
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
- `--issue <n> --ended-run <id>` (`--ended-run` needs `--issue`): checks the ended
  run first (see "Ended runs"); only when the check returns `route` does the Issue's
  route (`routeOneIssue`) run. A failure of the check sets `pending` on the Issue.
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

## Ended runs

The second line of defense (#815): a stage Job that fails, is cancelled or times out
must not leave its Issue silent, even when its `job-failed` step never ran or failed.
The wake (rule 4) turns the end of an unsuccessful shared-runner run of an Issue into
one route run `… · route after <id>` in that Issue's concurrency group, so no other
run of the Issue is in progress while it reads. `checkEndedRun(client, issue,
runRepo, id, ownRunId, log)` (`ended-run.ts`) re-reads the run
(`GET …/actions/runs/{id}`) and decides, in order:

0. the run's `path` is not the shared runner or its title does not name this Issue:
   nothing (a wrong id writes nothing);
1. the Issue is closed or has neither `scope` nor `request`: nothing;
2. the run has not completed, or its conclusion counts as success (`runState`):
   nothing;
3. a newer run of the Issue supersedes it: nothing. `readRunsSince(created_at)` lists
   the execution repository's runs; only shared-runner runs whose title names the
   Issue count, never this route run (`NIBFIN_RUN_ID`). A later attempt of the same
   run supersedes it, and so does a run with a larger id whose stage is not `route`
   (for an ended `route` run, any stage). The newer run reads GitHub itself;
4. the ended run is a `route` run, `pending` stands and `readRepairNeed` is not
   `null`: `route`. The route run that held the Issue's repair was killed, so the
   Issue's normal route continues it (`resume` of the `repairing` record, or `new`
   for an undecided stop) with the repair stage's own writes and redo rules. The
   check writes nothing, so the cause comment and the record that covers it stay
   valid;
5. the cause comment names the run but `pending` was removed after it: nothing, a
   person already acted;
6. otherwise `askPersonOnce` with the run's cause and its URL. For `failure` and
   `timed_out` the failed jobs' logs (`readRunJobs`, `readJobLog`) are matched
   against `rateLimitedInLog` (fixed strings; a log is never copied anywhere): a match
   is `GITHUB_RATE_LIMITED`, with the limit while `readExhaustedLimit` still reports it
   exhausted and without it otherwise. `startup_failure` has no jobs, so it is
   `GITHUB_RATE_LIMITED` only while the limit is exhausted. Anything else, including
   `cancelled` and `stale`, is `JOB_FAILED` with the conclusion. `askPersonOnce`'s
   rules then apply: with `pending` standing nothing is written (except for an ended
   `repair` run under a `repairing` `agent` or `amend` record, R4.50), and when the
   current cause comment already names the run only the label is added.

`GITHUB_RATE_LIMITED` is temporary, so the repair stage removes `pending` and runs the
stage again (R4.42), also when the limit has reset since. The check dispatches
nothing itself; the `labeled` event of a new `pending` wakes the Issue as usual.

Cases that can still end silently, or that still need a person:

1. the wake run for the event fails (Action download, the limit still exhausted after
   its retries, a GitHub outage) and its report on the Issue fails too; its own end is
   not listened to, which would loop;
2. GitHub does not deliver the `workflow_run` or `labeled` event, or does not start
   the wake run;
3. the `· route after <id>` run fails before Core can report (image pull, container
   start, a lost runner) or is killed while it continues a repair: its `job-failed`
   step reports `JOB_FAILED` for `route` when it runs and no `pending` stands;
   otherwise nothing is written, and a resumable repair stays resumable until the
   Issue's next event. Its end wakes nothing, by design;
4. the check writes the comment and dies before the label: the comment stays without
   `pending` until the Issue's next event;
5. a shared-runner `@<ref>` route run that fails before it maps an Issue: no Issue is
   known;
6. until the workflows carry the `ended_run` input and the listener (installed by
   hand in Nibfin's own repositories, and by `gh nibfin upgrade` of the execution
   repository for users), the second line is not installed;
7. not silent, but needing the repair agent or a person: `job-failed` reported
   `JOB_FAILED` after the limit had already reset (a reported cause is never
   reclassified, since R4.47 counts its code); registry throttling of the image pull
   and secondary rate limits (`/rate_limit` does not show them); a run a person
   cancelled; a second rate-limit stop on the same Issue (R4.47); a repair agent Job
   that ended without a result (R4.50).

## Failures

Any failure of `nibfin run` or `nibfin route` once the Issue is known goes through
`requestPerson` (`src/stages/pending.ts`): the marked `pending` comment (the code and
message, the run URL from `NIBFIN_RUN_REPO`/`NIBFIN_RUN_ID`, the temporary note for
`GITHUB_READ_FAILED`, `GITHUB_WRITE_UNCONFIRMED`, `STAGE_GIT_FAILED`,
`TOOL_INSTALL_FAILED`, `AGENT_RUN_FAILED`, `STAGE_RESULT_INVALID` and
`GITHUB_RATE_LIMITED`, the usage-limit
note with the reset time for `AGENT_USAGE_LIMIT`, and "remove the `pending` label to
continue") and the `pending` label, confirmed by the read-back
labels. `STAGE_WRITER_ACTIVE` is a wait, not a failure: another Writer runs and its
own post-stage route continues the Issue. `nibfin run` prints it and exits 0;
`nibfin route` never raises it. When the `pending` write fails too (GitHub
unreachable), the run's failure is the only record.

Tests use a fake GitHub API (`fake-runner.test.ts` adds the execution repository).
