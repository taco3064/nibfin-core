import {
  type ActingClient,
  checkAssignable,
  closeIssueAs,
  deriveStage,
  freshReads,
  GitHubError,
  IssueClosedError,
  type IssueRef,
  type IssueSnapshot,
  nibfinLabels,
  type OriginIssue,
  readInstallationRepositories,
  readIssueSnapshot,
  readRepositoryInventory,
  reporting,
  setLabels,
  type Stage,
  upsertMarkedComment,
} from "../github/index.ts";
import {
  defaultStageDeps,
  issueOf,
  prepareStageJob,
  runStageAgent,
  type StageDeps,
  type StageJob,
} from "./agent.ts";
import type { JobContext } from "./context.ts";
import { PersonAskedError } from "./errors.ts";
import { runReference } from "./job-route.ts";
import {
  type NextAction,
  noNextAction,
  writeNextAction,
  writeNextActionAfterFailure,
} from "./next.ts";
import {
  describeFailure,
  pendingBody,
  pendingCauseOf,
  upsertCauseComment,
} from "./pending.ts";
import { trackProgress } from "./progress.ts";
import type { PromptSection } from "./prompt.ts";
import {
  listIssues,
  type PublishedIssue,
  type PublishOutcome,
  publishRequestPlan,
  type PublishScope,
  type Recheck,
  scopeRequestCommentKey,
} from "./scope-publish.ts";
import {
  defaultInvestigationResult,
  defaultPlanResult,
  type InvestigationResult,
  investigationRole,
  type PlanResult,
  parseInvestigationResult,
  parsePlanResult,
  planRole,
  type RequestPlan,
} from "./scope-roles.ts";
import { proposalRules } from "./scope-rules.ts";
import {
  type Assignability,
  assignabilitySection,
  readRequestSource,
  readScopeSources,
  type RequestSource,
  requestTextChanged,
  type ScopeSources,
  scopeSections,
} from "./scope-sources.ts";
import { readUsageSummary } from "./usage.ts";

export type { RequestPlan } from "./scope-roles.ts";
export {
  type PublishOutcome,
  type PublishScope,
} from "./scope-publish.ts";

/** The stage's dependencies plus the publication of a verified `PLAN_READY` plan. */
export interface ScopeDeps extends StageDeps {
  publish: (scope: PublishScope, plan: RequestPlan) => Promise<PublishOutcome>;
}

export const defaultScopeDeps: ScopeDeps = {
  ...defaultStageDeps,
  publish: publishRequestPlan,
};

function describeStage(stage: Stage): string {
  return stage.stage === "ineligible" ? `ineligible (${stage.reason})` : stage.stage;
}

type SnapshotReader = Pick<StageJob, "context" | "client" | "deps">;

/** The current snapshot, or `undefined` (logged) when the request is not at Scope. */
async function readScopeSnapshot(
  job: SnapshotReader,
): Promise<IssueSnapshot | undefined> {
  const { context, client, deps } = job;
  const snapshot = await readIssueSnapshot(client, context.repo, context.issue);
  client.issueGuard?.stopIfClosed(snapshot.issue.state);
  const stage = deriveStage(snapshot);
  if (stage.stage === "scope") {
    return snapshot;
  }
  const where = `${context.repo.owner}/${context.repo.repo}#${context.issue}`;
  deps.log(`${where} is not at the scope stage: ${describeStage(stage)}`);
  return undefined;
}

/**
 * The Scope stage of a `request` Issue (Proposal R3.2–R3.11, R4.8): a read-only
 * Investigation judges feasibility, and only a feasible judgment runs the read-only
 * Plan. The stage then comments and closes as not planned (already covered), comments
 * and adds `pending` (a person must decide), or hands a verified `PLAN_READY` plan to
 * `deps.publish` in memory. Writes the next action and returns the exit code. When a
 * publication write failed and the stage already added `pending` with its own
 * comment, it throws `PersonAskedError` with that failure. Other agent, result and
 * GitHub failures are thrown with their codes.
 */
export async function runScopeStage(
  context: JobContext,
  client: ActingClient,
  deps: ScopeDeps = defaultScopeDeps,
): Promise<number> {
  const progress = trackProgress(client);
  let next: NextAction;
  try {
    next = await scopeStage(context, progress.client, deps);
  } catch (error) {
    const { progressed } = progress;
    await writeNextActionAfterFailure(context, noNextAction, progressed, deps.log);
    throw error;
  }
  await writeNextAction(context, next, progress.progressed);
  return 0;
}

async function scopeStage(
  context: JobContext,
  client: ActingClient,
  deps: ScopeDeps,
): Promise<NextAction> {
  const snapshot = await readScopeSnapshot({ context, client, deps });
  if (snapshot === undefined) {
    return noNextAction;
  }
  const skills = [investigationRole.skill, planRole.skill];
  const job = await prepareStageJob(context, client, deps, skills);
  return scopeRound(job, deps, 1, snapshot);
}

/**
 * One round: the Investigation, then the Plan only when feasible, a re-read of the
 * request, and the action. An edit of the request starts another round, without a
 * limit; a request no longer at Scope stops the stage without writing.
 */
async function scopeRound(
  job: StageJob,
  deps: ScopeDeps,
  round: number,
  snapshot: IssueSnapshot,
): Promise<NextAction> {
  const { client } = job;
  const sources = await readScopeSources(client, snapshot, (text) =>
    job.context.tokens.redact(text),
  );
  deps.log(`Round ${round}: ${investigationRole.title}`);
  const judgment = await investigate(job, sources);
  let decision: Decision;
  if (judgment.outcome === "feasible") {
    deps.log(`Round ${round}: ${planRole.title}`);
    const { result, rulesNote } = await planRequest(job, sources, judgment);
    decision = planDecision(sources, judgment, result, rulesNote);
  } else {
    decision = judgmentDecision(judgment);
  }
  const current = await readScopeSnapshot(job);
  if (current === undefined) {
    return noNextAction;
  }
  const request = await readRequestSource(client, current);
  if (requestTextChanged(sources.request, request)) {
    deps.log(`Round ${round}: the request changed; investigating again`);
    return scopeRound(job, deps, round + 1, current);
  }
  return act({ job, deps, sources, round, request }, decision);
}

const investigateTask =
  "Judge the feasibility of the request below (Shape's Investigation, \"Feasibility " +
  'of a request"). Every GitHub fact you need is in the sections below; you cannot ' +
  "read GitHub yourself.";

async function investigate(
  job: StageJob,
  sources: ScopeSources,
): Promise<InvestigationResult> {
  const sections: PromptSection[] = [
    { title: "Task", body: investigateTask },
    ...scopeSections(sources),
  ];
  const defaults = defaultInvestigationResult(sources.request.repository);
  const check = parseInvestigationResult;
  return runStageAgent(job, investigationRole, sections, defaults, check);
}

const planTask =
  "Plan the Issues for the request below (Scope's Plan, with `## Requests`), from the " +
  "feasible judgment below. Every GitHub fact you need is in the sections below; you " +
  "cannot read GitHub yourself.";

async function planRequest(
  job: StageJob,
  sources: ScopeSources,
  judgment: Extract<InvestigationResult, { outcome: "feasible" }>,
): Promise<{ result: PlanResult; rulesNote?: string }> {
  const { client } = job;
  const { request } = sources;
  const inventories = [...sources.inventories];
  const names = [...new Set([request.repository, ...judgment.repositories])];
  for (const name of names.slice(1)) {
    const [owner, repo] = name.split("/");
    inventories.push(await readRepositoryInventory(client, { owner, repo }));
  }
  const rows: Assignability[] = [];
  for (const repository of names) {
    const [owner, repo] = repository.split("/");
    for (const login of request.assignees) {
      const assignable = await checkAssignable(client, { owner, repo }, login);
      rows.push({ repository, login, assignable });
    }
  }
  const investigation = [
    judgment.reason,
    "",
    `Repositories: ${judgment.repositories.join(", ")}`,
  ].join("\n");
  const sections: PromptSection[] = [
    { title: "Task", body: planTask },
    ...scopeSections({ ...sources, inventories }),
    { title: "Investigation judgment: feasible", body: investigation },
    assignabilitySection(rows),
  ];
  const origins = sources.origins.map((issue) => issue.url);
  const defaults = defaultPlanResult(request, origins);
  const rules = await proposalRules(job.context.proposal);
  if (rules.unchecked !== undefined) {
    job.deps.log(`Proposal rule ids not checked: ${rules.unchecked}`);
  }
  const context = {
    requestUrl: request.url,
    repositories: new Set(names),
    originUrls: new Set(origins),
    rules,
  };
  const check = (value: unknown) => parsePlanResult(value, context);
  const result = await runStageAgent(job, planRole, sections, defaults, check);
  return { result, rulesNote: rules.unchecked };
}

interface Acting {
  job: StageJob;
  deps: ScopeDeps;
  sources: ScopeSources;
  round: number;
  /** The request as the last re-read found it. */
  request: RequestSource;
}

function listOrigins(origins: readonly OriginIssue[]): string {
  if (origins.length === 0) {
    return "None yet.";
  }
  return origins
    .map((issue) => {
      const reason = issue.stateReason === null ? "" : `, ${issue.stateReason}`;
      return `- ${issue.url} (${issue.state}${reason})`;
    })
    .join("\n");
}

function coveredBody(
  judgment: Extract<InvestigationResult, { outcome: "already-covered" }>,
) {
  const parts = [
    "Nibfin's Scope stage found this request already covered, so it is closed as " +
      "not planned.",
  ];
  if (judgment.covering !== null) {
    parts.push(`Covering Issue: ${judgment.covering}`);
  }
  parts.push(judgment.reason);
  return parts.join("\n\n");
}

/** What the stage does with the round's results. */
type Decision =
  | {
      kind: "covered";
      judgment: Extract<InvestigationResult, { outcome: "already-covered" }>;
    }
  | { kind: "person"; verdict: string; reason: string }
  | { kind: "publish"; plan: RequestPlan };

function judgmentDecision(
  judgment: Exclude<InvestigationResult, { outcome: "feasible" }>,
): Decision {
  switch (judgment.outcome) {
    case "already-covered":
      return { kind: "covered", judgment };
    case "not-feasible":
      return { kind: "person", verdict: "Not feasible", reason: judgment.reason };
    case "needs-person":
      return { kind: "person", verdict: "Needs a person", reason: judgment.reason };
  }
}

function planDecision(
  sources: ScopeSources,
  judgment: Extract<InvestigationResult, { outcome: "feasible" }>,
  plan: PlanResult,
  rulesNote: string | undefined,
): Decision {
  if (plan.outcome !== "PLAN_READY") {
    return { kind: "person", verdict: plan.outcome, reason: plan.reason };
  }
  if (plan.deduplication === "unverified") {
    const verdict = "PLAN_READY without verified deduplication";
    return { kind: "person", verdict, reason: plan.report };
  }
  const { report, issues, rootCause } = plan;
  const request = sources.request.url;
  const investigation = judgment.reason;
  return {
    kind: "publish",
    plan: {
      request,
      investigation,
      report,
      issues,
      rootCause,
      ...(rulesNote === undefined ? {} : { rulesNote }),
    },
  };
}

interface PersonDecision {
  verdict: string;
  reason: string;
  /** The Issues publication created or reused so far, when it ran. */
  published?: readonly PublishedIssue[];
}

function personBody(decision: PersonDecision, origins: readonly OriginIssue[]) {
  return [
    "Only a person can decide how this request continues, so Nibfin added `pending`.",
    `Judgment: ${decision.verdict}`,
    decision.reason,
    ...(decision.published === undefined
      ? []
      : [`Issues published so far:\n${listIssues(decision.published)}`]),
    `The request's own Issues:\n${listOrigins(origins)}`,
    "Record the decision in the authority or change the request, then remove " +
      "`pending`; the Scope stage then starts again from the feasibility check.",
  ].join("\n\n");
}

async function addPending(client: ActingClient, issue: IssueRef): Promise<void> {
  const labels = await setLabels(client, issue, { add: [nibfinLabels.pending] });
  if (!labels.includes(nibfinLabels.pending)) {
    const operation = `add pending to ${issue.owner}/${issue.repo}#${issue.number}`;
    const cause = new Error("pending was not read back");
    throw new GitHubError("GITHUB_WRITE_UNCONFIRMED", operation, cause);
  }
}

/**
 * Hands the plan to publication with a re-check like step 5 of the round, and ends the
 * run from its outcome: an edit starts the next round; a person outcome comments and
 * adds `pending`.
 */
async function publish(acting: Acting, plan: RequestPlan): Promise<NextAction> {
  const { job, deps, sources } = acting;
  const { client } = job;
  const issue = issueOf(job.context);
  let latest: IssueSnapshot | undefined;
  const recheck = async (): Promise<Recheck> => {
    // Nothing may have been written since the last read; read GitHub again.
    freshReads(client);
    const current = await readScopeSnapshot(job);
    if (current === undefined) {
      return "stopped";
    }
    const request = await readRequestSource(client, current);
    if (!requestTextChanged(sources.request, request)) {
      return "scope";
    }
    latest = current;
    return "changed";
  };
  const scope: PublishScope = {
    client,
    issue,
    assignees: acting.request.assignees,
    redact: (text) => job.context.tokens.redact(text),
    log: deps.log,
    recheck,
    registeredRepositories: () => readInstallationRepositories(client),
  };
  const outcome = await deps.publish(scope, plan);
  switch (outcome.kind) {
    case "published":
    case "stopped":
      return noNextAction;
    case "changed":
      deps.log(`Round ${acting.round}: the request changed; investigating again`);
      return scopeRound(job, deps, acting.round + 1, latest as IssueSnapshot);
    case "person":
      return askAfterPublish(acting, outcome);
  }
}

/**
 * A person outcome of publication: the `scope-request` comment with the verdict, the
 * reason and the Issues published so far, then `pending`. The comment starts with a
 * fresh stop line (`upsertCauseComment`). After a failed write the comment also
 * carries the generic `pending` comment's content (code, run URL, message, temporary
 * note) and its stop line the same facts, which the repair stage reads; the Job log
 * gets the original failure (R1.14), and it is thrown as `PersonAskedError`, so the
 * CLI adds no second comment. When that comment or label cannot be
 * written, the original failure is thrown for the CLI's generic `pending`.
 */
async function askAfterPublish(
  acting: Acting,
  outcome: Extract<PublishOutcome, { kind: "person" }>,
): Promise<NextAction> {
  const { job, deps, sources } = acting;
  const { client, context } = job;
  const issue = issueOf(context);
  const person = personBody(outcome, sources.origins);
  if (!("error" in outcome)) {
    const comment = await upsertCauseComment(
      client,
      issue,
      scopeRequestCommentKey,
      () => person,
    );
    await addPending(client, issue);
    deps.log(`${outcome.verdict}: a person must decide (${comment.url})`);
    return noNextAction;
  }
  const { error } = outcome;
  deps.log(`nibfin: ${describeFailure(error)}`);
  const url = runReference(context);
  try {
    await reporting(error, async () => {
      const comment = await upsertCauseComment(
        client,
        issue,
        scopeRequestCommentKey,
        (withMessage) => `${person}\n\n${pendingBody(error, url, withMessage)}`,
        pendingCauseOf(error, url),
      );
      await addPending(client, issue);
      deps.log(`${outcome.verdict}: a person must decide (${comment.url})`);
    });
  } catch (failure) {
    if (failure instanceof IssueClosedError) {
      throw failure;
    }
    deps.log(`nibfin: could not ask a person: ${describeFailure(failure)}`);
    throw error;
  }
  throw new PersonAskedError(error);
}

async function act(acting: Acting, decision: Decision): Promise<NextAction> {
  const { job, deps, sources } = acting;
  const { client } = job;
  const issue = issueOf(job.context);
  if (decision.kind === "publish") {
    return publish(acting, decision.plan);
  }
  if (decision.kind === "covered") {
    const usage = await readUsageSummary(client, issue, deps.log);
    const body = `${coveredBody(decision.judgment)}\n\n${usage}`;
    const comment = await upsertMarkedComment(
      client,
      issue,
      scopeRequestCommentKey,
      body,
    );
    deps.log(`Already covered (${comment.url})`);
    if ((await readScopeSnapshot(job)) === undefined) {
      return noNextAction;
    }
    await closeIssueAs(client, issue, "not_planned");
    deps.log("Closed the request as not planned");
    return noNextAction;
  }
  const body = personBody(decision, sources.origins);
  const comment = await upsertCauseComment(
    client,
    issue,
    scopeRequestCommentKey,
    () => body,
  );
  await addPending(client, issue);
  deps.log(`${decision.verdict}: a person must decide (${comment.url})`);
  return noNextAction;
}
