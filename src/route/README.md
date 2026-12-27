# `src/route`

Decides from GitHub state what runs next for an Issue, and dispatches it to the
Nibfin Worker. GitHub events only wake an Issue; this module is the one authority for
"what runs next".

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
true`; a stale one falls to rule 4) that still asks for the fix (`asksForFix`: the
   review threads it lists are not settled) → `deliver review`; `review` whose PR has a
   current `approval-wait` comment that still waits (`readApprovalWait(...)?.kind
=== "waiting"`: writers' approvals missing, or a writer's request for changes
   that is older or answered in its review threads) → `null` until a submitted review wakes the Issue (#725,
   #726); approvals met or changes requested on the head → `finish` (#755);
4. any other delivery stage → `shapeNextAction(stage, issue)` (`done` → `finish`,
   `conflict` → `deliver conflict`, `awaiting-*` → `null`);
5. closed as delivered (`closedAsDelivered`: Closed + `delivered`, whoever closed
   it, also by hand without Nibfin's closing comment, R4.11) with `scope` or
   `request` → `finish` (wake-only redo, R4.29, R5.74);
6. anything else (paused, `pending`, neither `scope` nor `request`, blocked, no
   Assignee) → `null`. This includes a closed, `delivered` Issue with neither `scope`
   nor `request`, a person's own step: no stage runs and nothing is written on it, and
   its route job wakes the Issues it blocks (see "Commands").

`readRoute` also gives `repair`: for an Issue that derives `ineligible (pending)`,
its repair need (`readRepairNeed`, see "Repair stage" in `src/stages`), else `null`.
`continueAfterStage` ignores it. An invalid `.nibfin/settings.json` (`CONFIG_INVALID`) is
tolerated only to find the repair need of a `pending` Issue whose current cause code
is `CONFIG_INVALID`: the route is then `null` with that need, so the repair stage
runs; every other Issue still fails with the diagnostic (R7.2). `nibfin route --issue` runs `runRepair` when the
route is `null` and `repair` is not; when it removes `pending`, the command reads the
route again and dispatches it through `dispatchStage` (`rerouteIssue`, the one
re-dispatch, R4.42). A stop the code cannot decide is handed to the repair agent: the
route plans the `repair` dispatch with `state.assignees` (`RouteState` carries the
Issue's Assignees for that) before it writes any record (see "Repair agent" in
`src/stages`). A failure inside the repair stage sets `pending` with
``- Stage: `repair` `` (R4.50); any other failure takes the usual path. `--sha` only
wakes each Issue's route job, which does the repair.

`assignees` holds all the Issue's Assignees (`{ id, login }`, GitHub's order); without
one the route is `null`. Only the first one is dispatched to (Proposal R4.20).
`readRoute` also says whether the Issue is open. The actor (for marked comments) is
the App bot the job acts as.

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
`event-issues.ts`, which imports only `src/github`; `route.ts` and the barrel
re-export them.

## Wake

Events only wake an Issue (R4.35). `wakeTargetOf(eventName, payload, repo)`
(`wake-target.ts`) decides from the event payload alone what an event names. It
imports no Node or GitHub client code, so the Nibfin Worker (`src/worker`) can use it.
It gives a target and, where one is named below, the writer who must have admin or
write permission before the target is woken:

1. `issues`: a delivery by hand wakes the Issue whatever its other labels: a
   `labeled delivered` on an Issue whose payload state is not `open` (a person closed
   it and marked it delivered afterwards), or a `closed` on an Issue that already has
   `delivered` (marked first). Any other event needs `scope` or `request`, and a
   `labeled` or `unlabeled` `shaped` or `delivered` wakes nothing (any other label
   change, such as re-adding a flow label or removing `pause`, and
   `assigned`/`unassigned` wake). Nibfin adds `delivered` while the Issue is still
   open, so its own label add stays filtered; target `{ issue }`, writer the sender;
2. `pull_request_review`: a `nibfin/issue-*` head of the same repository, target
   `{ branch }`, writer the sender;
3. `workflow_run`: of a `workflow_dispatch` on the default branch,
   `{ verify: true }` (the repository's verification job); from `pull_request`, a `nibfin/issue-*` head branch of the same
   repository, target `{ branch }`; a run that fails that check is not routed (never
   by its commit); from anything else, `{ sha: head_sha }`;
4. `check_suite`: not of the `github-actions` app and with a head branch,
   `{ branch }`;
5. `status`: `{ sha }`; `push`: only to the default branch, `{ sha: after }`;
6. any other event is not routed.

A payload without a field its event always has, or with it of the wrong type, is
`STAGE_INPUT_INVALID`; any other field of the wrong type is ignored (a `labels` that is
not a list means no labels).

## Dispatch

Every dispatch is a wake of the Nibfin Worker through the job socket's
`POST /jobs {repo, issue, stage, reason?, assignee?, title?}` (Proposal R4.32). A
`WorkerScope` carries the client, the socket, the running job and the log.

- `202` (queued or merged) is a dispatch. `200 ignored` (`ASSIGNEE_NOT_SERVED`: this
  Worker does not serve the Assignee) is an ordinary assignment, logged with nothing
  written (R4.22). `404 REPO_NOT_REGISTERED` (a downstream repository this Worker does
  not handle) is logged and skipped. Any other answer, `HOST_WAKE_OUT_OF_SCOPE`
  included, fails with that code (R1.14).
- `dispatchRoute(scope, repo, { issue }, reason?)` wakes the Issue's route;
  `nibfin route --sha` maps the commit to its Issues first.
- `planDispatch(scope, repo, issue, target)` takes only the first Assignee (R4.20) and
  returns `ready` (with that Assignee) or, without one, `none`; it reads and writes
  nothing. The Worker merges duplicate jobs (R4.36), and the stage's own job asks for
  consent when it starts (`askForConsent`). `target.stage` may also be `repair`:
  `repairDispatcher` gives the repair stage (`runRepair`) the plan and dispatch of
  `stage: repair` with the Issue's Assignees.
- `dispatchStage` plans the route's stage and sends it to the planned Assignee, with
  the route's reason; `finish` of the job's own Issue passes on the job's
  `commit:<sha>` signal. It and `repairDispatcher` send the Issue's title that
  `readRoute` read (`RouteState.title`), so `/live` shows it whichever event started the
  chain; a blank one or one over 256 characters is left out. Route and verify wakes
  send none. It returns whether the Worker queued the job.
- Consent (`askForConsent`): when the Issue's job starts, on whichever station, it asks
  about its first Assignee only (R4.26, `askWorkerConsent` in `src/cli`). An
  Assignee other than the repository's owner who has no Nibfin comment
  `consent-<user id>` on the Issue (`findMarkedComment`; other authors never count) and
  whom someone else assigned is unasked. With any unasked, it adds `pause` (confirmed
  by the read-back labels, else `GITHUB_WRITE_UNCONFIRMED`), then writes one marked
  `consent-<user id>` comment per unasked Assignee in GitHub's order, mentioning them,
  and the job stops. Removing `pause` is the go-ahead; the comment says this is a
  consent step, not a security control. Each Assignee is asked once per Issue.
- Who assigned (`assignedOwnWork`), read only for an Assignee who is not the owner and
  has no consent comment. The assignment in force is the latest `assigned` event for
  them; users are compared by id. No question is needed when its assigner is the
  Assignee, or when the Nibfin App is both the Issue's author and the assigner and a
  body line `Origin: <Issue URL>` names a `request`, open or closed, that has the same
  Assignee (an Issue the Scope stage split from it). Anything else is asked. So is a
  case GitHub cannot answer (no event, no assigner, or a read that fails after its
  retries, such as a request in a repository the job's token does not cover): the job
  log names the Issue and the cause, and the job does not fail.
- `rerouteIssue`: after the repair stage removed `pending` (in the route job or the
  repair job), reads the route again and dispatches it through `dispatchStage`, or
  logs that nothing runs.

## Commands

`nibfin route --repo <owner>/<repo> (--issue <n> | --sha <sha>)` runs as a Worker job:
it needs `NIBFIN_JOB`, `NIBFIN_GITHUB_BOT` and `NIBFIN_HOST_SOCKET` (see
`src/stages/README.md`) and `NIBFIN_GITHUB_TOKEN`, and the options must name the job's
repository and Issue or commit. Before routing it checks the job's writers (R3.56): a
job that is not `unconditional` needs one writer that is an App bot (`<slug>[bot]`,
acting through its installation) or has admin or write permission; otherwise it logs
"not routed" and exits 0 with nothing written. With `--issue`, an Issue someone closes
during the run gets no further write (`ISSUE_CLOSED`, see "An Issue closed during a
Job" in `src/stages/README.md`).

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
  the repair stage hands it to the repair agent. An Issue without an Assignee is only
  logged. Only the Issue's own job that names its first Assignee, which the Worker
  queues only when that Assignee registered the repository, writes the stop; any other
  job (such as a route job without an Assignee) sends a `route` job naming the first
  Assignee, which the Worker ignores when it does not serve them (R4.22). An Issue that
  already has `pending` derives `pending`, not `blocked`, so the stop is written once;
  removing `pending` without a fix stops it again on its next route.
  A write failure takes the usual `askPerson` path.
- A close without delivery, or a delivery by hand with no stage to run: when a closed
  Issue's route is `null`, `wakeBlocked` reads the Issues it blocks (`readBlocking`)
  and wakes the route of each open one, in its own repository (R4.29, R4.30). Each then
  decides in its own job: a hand-delivered Issue with neither `scope` nor `request`
  releases them, and after a close without delivery `stopUndelivered` runs there. Only
  a close that gets a route job (an Issue with `scope` or `request`, or one delivered
  by hand) wakes them; the Issues blocked by any other Issue closed without delivery
  get `pending` at their next route, or when another
  of their blockers is delivered (the stages' `wakeDownstream` also wakes an Issue
  whose remaining blockers include one closed without `delivered`). A failed read sets
  `pending` on the closed Issue.
- Under after-merge verification (`.nibfin/settings.json` without `waitForCi: true`, Proposal
  R3.31) the merge itself delivers: `--sha` maps no Issue and exits 0, and `cdWaiters`
  (below) wakes nobody. When the repository declares a verification line
  (`src/verify`) and the commit is the default branch head, it wakes the `verify` job
  with `POST /jobs {repo, stage: "verify"}`; otherwise it logs that commits wake
  nothing. A failed mode read
  fails the `--sha` run without `pending`, as a failed mapping does. A pull request a
  person merged outside Nibfin is closed at the Issue's next routed event.
- `--sha`: wakes one route job for each mapped Issue in turn, so every stage decision
  for an Issue happens in that Issue's own job, which the Worker serializes. The wake
  of an Issue whose newest merge is that commit carries the reason `commit:<sha>`; the
  Issue's route passes it on to `finish` (R3.35). A failed wake sets `pending` on that
  Issue only; the other Issues are still woken and the command exits 1. Nothing for an
  unrelated commit; a failed read while mapping fails the run before any Issue is
  known, without `pending`.
- Waiters on a red `main` (#772): after `--sha <X>` (whether X maps to an Issue or
  not), and after a closed Issue's own route with its newest merge as X (when it has
  one), `cdWaiters` runs. It reads the default branch and X's CD and stops while a run
  of that CD is pending: the completion event of that CD runs it later. It reads the
  push-head page (`readBaseHeads`) and stops when X is not on it. Candidates are the
  head just newer than X when its CD has a failure, and the heads older than X,
  walking back while their CD has a failure. Every Issue of a candidate
  (`issuesOfCommit`, the same mapping as `--sha`), when open, not one of X's own Issues
  (or the closed Issue) and not woken yet, gets one route wake; every wake is logged.
  A woken Issue derives its own stage in its own job; a repeated wake is harmless. A
  failure in the `--sha` walk sets `pending` on X's first Issue, when X has one; in the
  closed-Issue walk, on the closed Issue.

After `nibfin run` exits 0 (`continueAfterStage`), Core reads the stage's next-action
file and wakes the route of each `wake` target first. Its reads go to GitHub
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

## Failures

Any failure of `nibfin run` or `nibfin route` once the Issue is known goes through
`requestPerson` (`src/stages/pending.ts`): the marked `pending` comment (the code and
message, the run as `job <id>`, the temporary note for `GITHUB_READ_FAILED`,
`GITHUB_WRITE_UNCONFIRMED`, `STAGE_GIT_FAILED`, `TOOL_INSTALL_FAILED`,
`AGENT_RUN_FAILED` and `STAGE_RESULT_INVALID`, the usage-limit note with the reset time
for `AGENT_USAGE_LIMIT`, and "remove the `pending` label to continue") and the
`pending` label, confirmed by the read-back labels. When the `pending` write fails too
(GitHub unreachable), the run's failure is the only record. An Issue closed during the
run gets neither. A failed run writes its cause code to `NIBFIN_RESULT_FILE`.

Tests use a fake GitHub API and a recording job socket
(`src/stages/fake-worker.test.ts`).
