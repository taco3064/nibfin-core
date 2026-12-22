// The `pause` and `resume` tools: add or remove the labels of up to 20 Issues with one
// GraphQL mutation and one read-back query, without confirmation (Proposal R5.52);
// `resume` removes `pending` too (R5.51). Only where the user has triage or higher
// (R9.20).
import { graphql } from "./github-issues.ts";
import { repoAccess } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import { WorkerError } from "./http.ts";
import {
  type Arguments,
  invalid,
  issueArgument,
  issueSchema,
  onlyKeys,
  repoArgument,
  repoSchema,
  type IssueTool,
} from "./mcp-issue-tool.ts";
import { toolResult } from "./mcp-tools.ts";

const pauseLabel = "pause";
const pendingLabel = "pending";
const maxIssues = 20;

/**
 * Repositories whose permission is read with REST in one call. With the three GraphQL
 * requests that is 12 GitHub calls, 48 with every retry, within the 50 subrequests of
 * a Workers Free request.
 */
const maxFallbacks = 9;

/** The values of `viewerPermission` that are triage or higher. */
const triageRoles = [
  "TRIAGE",
  "MODERATE",
  "TRIAGE_PLUS",
  "WRITE",
  "MAINTAIN",
  "ADMIN",
];

function tool(
  name: "pause" | "resume",
  title: string,
  description: string,
): IssueTool {
  return {
    checksArguments: true,
    definition: {
      name,
      title,
      description:
        `${description} Applies at once, without confirmation. Needs triage on each ` +
        "repository; an Issue without it is skipped.",
      inputSchema: {
        type: "object",
        properties: {
          issues: {
            type: "array",
            minItems: 1,
            maxItems: maxIssues,
            items: {
              type: "object",
              properties: { repo: repoSchema, issue: issueSchema },
              required: ["repo", "issue"],
              additionalProperties: false,
            },
          },
        },
        required: ["issues"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: true,
      },
    },
    run: ({ deps }, token, args) => run(deps, token, args, name === "pause"),
  };
}

export const pauseTool =
  tool("pause", "Pause Issues", "Pause Issues: add the pause label.");
export const resumeTool =
  tool("resume", "Resume Issues",
    "Resume Issues: remove the pause and pending labels.");

interface Target {
  repo: string;
  issue: number;
}

function targetsOf(args: Arguments): Target[] {
  onlyKeys(args, ["issues"]);
  const { issues } = args;
  if (!Array.isArray(issues) || issues.length < 1 || issues.length > maxIssues) {
    throw invalid(`issues must list 1 to ${maxIssues} Issues`);
  }
  const targets = issues.map((item: unknown) => {
    if (typeof item !== "object" || item === null) {
      throw invalid("each of issues must be {repo, issue}");
    }
    const entry = item as Arguments;
    onlyKeys(entry, ["repo", "issue"]);
    return { repo: repoArgument(entry.repo), issue: issueArgument(entry.issue) };
  });
  const distinct = new Set(
    targets.map(({ repo, issue }) => `${repo.toLowerCase()}#${issue}`));
  if (distinct.size < targets.length) {
    throw invalid("issues lists one Issue twice");
  }
  return targets;
}

interface Labels {
  paused: boolean;
  pending: boolean;
}

interface Found extends Labels {
  id: string;
}

interface Repository {
  viewerPermission: unknown;
  pause: string | undefined;
  pending: string | undefined;
  /** The listed Issues GitHub answered, by number. */
  issues: Map<number, Found>;
}

const objectOf = (value: unknown) =>
  typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;

const idOf = (value: unknown) => {
  const id = objectOf(value)?.id;
  return typeof id === "string" ? id : undefined;
};

function foundIssue(value: unknown): Found | undefined {
  const id = idOf(value);
  if (id === undefined) {
    return undefined;
  }
  const nodes = objectOf(objectOf(value)!.labels)?.nodes;
  const names = Array.isArray(nodes) ? nodes.map((node) => objectOf(node)?.name) : [];
  return {
    id,
    paused: names.includes(pauseLabel),
    pending: names.includes(pendingLabel),
  };
}

/**
 * One query for the listed Issues, each repository once, with what the labels and the
 * user's permission there are. Keyed by the repository's name in lower case; a
 * repository GitHub does not answer is left out.
 */
async function look(
  deps: GitHubDeps,
  token: string,
  targets: readonly Target[],
): Promise<Map<string, Repository>> {
  const listed = new Map<string, { repo: string; numbers: number[] }>();
  for (const { repo, issue } of targets) {
    const key = repo.toLowerCase();
    const entry = listed.get(key) ?? { repo, numbers: [] };
    entry.numbers.push(issue);
    listed.set(key, entry);
  }
  const entries = [...listed.entries()];
  const declared: string[] = [];
  const variables: Record<string, unknown> = {};
  const fields = entries.map(([, { repo, numbers }], r) => {
    [variables[`o${r}`], variables[`n${r}`]] = repo.split("/");
    declared.push(`$o${r}: String!`, `$n${r}: String!`);
    const issues = numbers.map((number, i) => {
      variables[`i${r}_${i}`] = number;
      declared.push(`$i${r}_${i}: Int!`);
      return `i${i}: issue(number: $i${r}_${i}) ` +
        "{ id labels(first: 100) { nodes { name } } }";
    });
    return `r${r}: repository(owner: $o${r}, name: $n${r}) { viewerPermission ` +
      `pause: label(name: "${pauseLabel}") { id } ` +
      `pending: label(name: "${pendingLabel}") { id } ${issues.join(" ")} }`;
  });
  const query = `query(${declared.join(", ")}) { ${fields.join(" ")} }`;
  const { data } = await graphql(deps, token, query, variables);
  const repositories = new Map<string, Repository>();
  entries.forEach(([key, { numbers }], r) => {
    const found = objectOf(data[`r${r}`]);
    if (found === undefined) {
      return;
    }
    const issues = new Map<number, Found>();
    numbers.forEach((number, i) => {
      const issue = foundIssue(found[`i${i}`]);
      if (issue !== undefined) {
        issues.set(number, issue);
      }
    });
    repositories.set(key, {
      viewerPermission: found.viewerPermission,
      pause: idOf(found.pause),
      pending: idOf(found.pending),
      issues,
    });
  });
  return repositories;
}

/**
 * Per repository the code that refuses its Issues, or none. GitHub may leave
 * `viewerPermission` null for an App's user token; REST decides then.
 */
async function permissions(
  deps: GitHubDeps,
  token: string,
  repositories: Map<string, Repository>,
): Promise<Map<string, string | undefined>> {
  const refusals = new Map<string, string | undefined>();
  let fallbacks = 0;
  for (const [key, { viewerPermission, issues }] of repositories) {
    if (typeof viewerPermission === "string") {
      const allowed = triageRoles.includes(viewerPermission);
      refusals.set(key, allowed ? undefined : "TRIAGE_REQUIRED");
    } else if (issues.size > 0 && fallbacks === maxFallbacks) {
      refusals.set(key, "PERMISSION_UNKNOWN");
    } else if (issues.size > 0) {
      fallbacks += 1;
      const access = await repoAccess(deps, token, key);
      const refusal = access?.triage === false ? "TRIAGE_REQUIRED" : undefined;
      refusals.set(key, access === undefined ? "ISSUE_NOT_FOUND" : refusal);
    }
  }
  return refusals;
}

interface Change {
  target: Target;
  id: string;
  labelIds: string[];
}

/** One mutation with a field per Issue; the read-back tells what it did. */
async function mutate(
  deps: GitHubDeps,
  token: string,
  changes: readonly Change[],
  pause: boolean,
): Promise<void> {
  const written = changes.filter((change) => change.labelIds.length > 0);
  if (written.length === 0) {
    return;
  }
  const field = pause ? "addLabelsToLabelable" : "removeLabelsFromLabelable";
  const declared: string[] = [];
  const variables: Record<string, unknown> = {};
  const fields = written.map(({ id, labelIds }, i) => {
    variables[`t${i}`] = id;
    variables[`l${i}`] = labelIds;
    declared.push(`$t${i}: ID!`, `$l${i}: [ID!]!`);
    return `m${i}: ${field}(input: { labelableId: $t${i}, labelIds: $l${i} }) ` +
      "{ clientMutationId }";
  });
  const query = `mutation(${declared.join(", ")}) { ${fields.join(" ")} }`;
  try {
    await graphql(deps, token, query, variables);
  } catch (error) {
    // Part of it may still be done; a refused token fails the call, to be refreshed.
    if (!(error instanceof WorkerError) || error.code === "USER_TOKEN_INVALID") {
      throw error;
    }
  }
}

interface Outcome {
  repo: string;
  issue: number;
  /** Null when the Issue could not be read. */
  paused: boolean | null;
  pending: boolean | null;
  code?: string;
}

async function run(
  deps: GitHubDeps,
  token: string,
  args: Arguments,
  pause: boolean,
): Promise<object> {
  const targets = targetsOf(args);
  const repositories = await look(deps, token, targets);
  const refusals = await permissions(deps, token, repositories);
  const changes: Change[] = [];
  const outcomes = targets.map((target): Outcome => {
    const key = target.repo.toLowerCase();
    const repository = repositories.get(key);
    const found = repository?.issues.get(target.issue);
    const labels = { paused: found?.paused ?? null, pending: found?.pending ?? null };
    const skip = (code: string) => ({ ...target, ...labels, code });
    if (repository === undefined || found === undefined) {
      return skip("ISSUE_NOT_FOUND");
    }
    const refusal = refusals.get(key);
    if (refusal !== undefined) {
      return skip(refusal);
    }
    if (pause && repository.pause === undefined) {
      return skip("LABEL_MISSING");
    }
    const names = pause ? [repository.pause] : [repository.pause, repository.pending];
    const labelIds = names.filter((id) => id !== undefined);
    changes.push({ target, id: found.id, labelIds });
    return { ...target, ...labels };
  });
  if (changes.length > 0) {
    await mutate(deps, token, changes, pause);
    const read = await look(deps, token, changes.map((change) => change.target));
    for (const outcome of outcomes.filter((item) => item.code === undefined)) {
      const found = read.get(outcome.repo.toLowerCase())?.issues.get(outcome.issue);
      outcome.paused = found?.paused ?? null;
      outcome.pending = found?.pending ?? null;
      const reached = found !== undefined &&
        (pause ? found.paused : !found.paused && !found.pending);
      if (!reached) {
        outcome.code = "NOT_CONFIRMED";
      }
    }
  }
  const none = outcomes.every((outcome) => outcome.code !== undefined);
  return toolResult({ issues: outcomes }, none);
}
