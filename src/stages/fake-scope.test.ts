// The GitHub world, agent results and dependencies the Scope stage tests run against.
// It holds no tests of its own.
import { type FakeRequest, failure } from "../github/fake-github.test.ts";
import { operationOf } from "../github/fake-issue-record.test.ts";
import type { JobContext } from "./context.ts";
import {
  agentResult,
  type AgentStep,
  answerCommentQuery,
  fakeDeps,
  fakeIssue,
  type FakeIssue,
  fakeIssues,
  jobContext,
  makeCommittedWorkspace,
} from "./fake-job.test.ts";
import {
  type PublishOutcome,
  type PublishScope,
  type RequestPlan,
  runScopeStage,
  type ScopeDeps,
} from "./scope.ts";

export const workspace = await makeCommittedWorkspace("scope-");

export const requestUrl = "https://github.com/acme/app/issues/1";
export const ownUrl = "https://github.com/acme/lib/issues/7";

const page = <T>(nodes: T[]) => ({
  pageInfo: { hasNextPage: false, endCursor: null },
  nodes,
});
const list = <T>(nodes: T[]) => ({ totalCount: nodes.length, nodes });

interface World {
  visibility: Record<string, string>;
  /** Whether each `owner/repo:login` can be assigned; unlisted logins can. */
  unassignable: Set<string>;
  /** The request's own Issue on acme/lib, if any. */
  origin: "open" | "closed" | false;
}

/** acme/lib holds an open and a closed Issue and an open pull request; acme/app none. */
const lib = (repository: string) => repository === "acme/lib";

function openIssues(repository: string, world: World) {
  const nodes = lib(repository)
    ? [
        {
          number: 50,
          url: "https://github.com/acme/lib/issues/50",
          title: "Existing work in lib",
          body: "Existing body",
          labels: list([{ name: "scope" }]),
          assignees: list([{ login: "taco" }]),
          issueDependenciesSummary: { totalBlockedBy: 1 },
          blockedBy: {
            nodes: [{ url: "https://github.com/acme/lib/issues/49", state: "OPEN" }],
          },
        },
      ]
    : [];
  return { visibility: world.visibility[repository], issues: page(nodes) };
}

function closedIssues(repository: string) {
  const nodes = lib(repository)
    ? [
        {
          number: 48,
          url: "https://github.com/acme/lib/issues/48",
          title: "Old work",
          stateReason: "COMPLETED",
          labels: list([{ name: "delivered" }]),
        },
        {
          number: 47,
          url: "https://github.com/acme/lib/issues/47",
          title: "Older work",
          stateReason: null,
          labels: list([]),
        },
      ]
    : [];
  return { issues: page(nodes) };
}

function openPulls(repository: string) {
  const nodes = lib(repository)
    ? [
        {
          number: 51,
          url: "https://github.com/acme/lib/pull/51",
          title: "Fix lib",
          headRefName: "nibfin/issue-50",
        },
      ]
    : [];
  return { pullRequests: page(nodes) };
}

/** The scope stage's GraphQL reads; the comment query as the stage fakes answer it. */
function graphql(world: World, main: FakeIssue) {
  return (request: FakeRequest) => {
    const operation = operationOf(request.body);
    const { variables } = request.body as {
      variables: { owner: string; repo: string };
    };
    const repository = `${variables.owner}/${variables.repo}`;
    const answer = (data: unknown) => ({ data: { data } });
    switch (operation) {
      case "RequestOrigins":
        return answer({
          repository: {
            issue: {
              timelineItems: page(
                world.origin !== false
                  ? [
                      {
                        __typename: "CrossReferencedEvent",
                        source: {
                          __typename: "Issue",
                          number: 7,
                          url: ownUrl,
                          title: "Earlier part",
                          body: `Part.\nOrigin: ${requestUrl}`,
                          state: world.origin === "closed" ? "CLOSED" : "OPEN",
                          stateReason: world.origin === "closed" ? "COMPLETED" : null,
                          repository: { nameWithOwner: "acme/lib" },
                          labels: list([]),
                          assignees: list([]),
                        },
                      },
                    ]
                  : [],
              ),
            },
          },
        });
      case "RepositoryOpenIssues":
        return answer({ repository: openIssues(repository, world) });
      case "RepositoryClosedIssues":
        return answer({ repository: closedIssues(repository) });
      case "RepositoryOpenPulls":
        return answer({ repository: openPulls(repository) });
      default:
        return answerCommentQuery([main], request);
    }
  };
}

export function setup(
  steps: AgentStep[],
  overrides: Partial<FakeIssue> = {},
  worldOverrides: Partial<World> = {},
) {
  const main = fakeIssue({ labels: ["request"], title: "Please add X", ...overrides });
  const issues = fakeIssues(main);
  const world: World = {
    visibility: { "acme/app": "PUBLIC", "acme/lib": "PRIVATE" },
    unassignable: new Set(),
    origin: false,
    ...worldOverrides,
  };
  const { github } = issues;
  github.routes.set("POST /graphql", graphql(world, main));
  github.routes.set("PATCH /repos/acme/app/issues/1", (request) => {
    const { state } = request.body as { state: "closed" };
    main.state = state;
    return { data: {} };
  });
  for (const repository of ["acme/app", "acme/lib"]) {
    github.routes.set(`GET /repos/${repository}/assignees/taco`, () =>
      world.unassignable.has(`${repository}:taco`)
        ? failure(404, "Not Found")
        : { status: 204 },
    );
  }
  const fake = fakeDeps(steps);
  const published: Array<{ scope: PublishScope; plan: RequestPlan }> = [];
  /** What the stubbed publication does; it records its call and stops by default. */
  const outcomes: Array<(scope: PublishScope) => Promise<PublishOutcome>> = [];
  const deps: ScopeDeps = {
    ...fake.deps,
    publish: (scope, plan) => {
      published.push({ scope, plan });
      const next = outcomes.shift();
      return next === undefined ? Promise.resolve({ kind: "stopped" }) : next(scope);
    },
  };
  const context: JobContext = jobContext(workspace);
  const run = () => runScopeStage(context, github.client, deps);
  return { issues, main, world, context, fake, deps, published, outcomes, run };
}

export const roleOf = (prompt: string) => /Your role is ([^.]+)\./.exec(prompt)?.[1];

export const feasible = agentResult({
  outcome: "feasible",
  reason: "Feasible in acme/lib's parser.",
  repositories: ["acme/lib"],
});
export const newIssue = {
  key: "parser",
  repository: "acme/lib",
  title: "Add the X parser",
  body: `Parse X.\n\nProposal rules: none\n\nOrigin: ${requestUrl}`,
  blockedBy: [],
};
export const planReady = (deduplication = "verified") =>
  agentResult({
    outcome: "PLAN_READY",
    deduplication,
    report: "## Plan\nOne Issue.",
    issues: [newIssue],
  });
