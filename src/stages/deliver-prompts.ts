import {
  type ActingClient,
  type DeliveryMode,
  type IssueRef,
  readIssueText,
} from "../github/index.ts";
import type { AcceptedHead } from "./git.ts";
import { fenced, type PromptSection } from "./prompt.ts";
import { readCurrentShape } from "./shape-wrong.ts";

/** The requirements both roles read, re-read for every run so the current text wins. */
export interface DeliverSources {
  issueUrl: string;
  title: string;
  body: string;
  /** The approved Shape: the marked `shape` comment without its marker. */
  shape: string;
  /** The version of that Shape text, from the same read. */
  shapeVersion: string;
}

/** The current sources; `undefined` when the Issue has no marked Shape comment. */
export async function readDeliverSources(
  client: ActingClient,
  issue: IssueRef,
  issueUrl: string,
): Promise<DeliverSources | undefined> {
  const text = await readIssueText(client, issue);
  const shape = await readCurrentShape(client, issue);
  if (shape === undefined) {
    return undefined;
  }
  return { issueUrl, ...text, shape: shape.text, shapeVersion: shape.version };
}

function sourceSections(sources: DeliverSources): PromptSection[] {
  const body = sources.body.trim() === "" ? "(no description)" : sources.body;
  return [
    {
      title: "Current Issue",
      body: `URL: ${sources.issueUrl}\nTitle: ${sources.title}\n\n${body}`,
    },
    { title: "Approved Shape", body: sources.shape },
  ];
}

const deliveryModeTexts: Record<DeliveryMode, string> = {
  traditional:
    "This repository uses the traditional delivery mode: pull request CI, review " +
    "and CD after the merge gate the delivery.",
  "verify-after-merge":
    "This repository uses after-merge verification: the Issue is delivered when its " +
    "pull request merges; full tests, deployment and e2e run after the merge.",
};

/** The declared commands in order, each in a code block of its own. */
export function commandList(commands: readonly string[]): string {
  return commands.map((command) => fenced(command, "sh")).join("\n\n");
}

/** What the Writer and Acceptor are told about the repository's `checks`. */
function checksText(checks: readonly string[] | undefined): string {
  if (checks === undefined) {
    return "The repository declares no `checks` in `.nibfin/settings.json`.";
  }
  return (
    "The repository declares these `checks` in `.nibfin/settings.json`; run them in " +
    "this order at the repository root:\n\n" +
    `${commandList(checks)}\n\n` +
    "Before the merge, the stage runs the same list on the rebased head in a fresh " +
    "checkout, which has the repository's dependencies only if one of these commands " +
    "installs them."
  );
}

/** The delivery mode, with the declared `checks` under after-merge verification. */
function deliveryModeSection(
  delivery: DeliveryMode,
  checks: readonly string[] | undefined,
): PromptSection {
  const text = deliveryModeTexts[delivery];
  const body =
    delivery === "traditional" ? text : `${text}\n\n${checksText(checks)}`;
  return { title: "Delivery mode", body };
}

export interface WriterInput {
  delivery: DeliveryMode;
  /** The `checks` of the base checkout's settings; `undefined` when none. */
  checks?: readonly string[];
  sources: DeliverSources;
  issue: number;
  base: string;
  branch: string;
  /** The open pull request of the branch; then pushes wait for Accept. */
  openPullUrl: string | undefined;
  fix: string | undefined;
  /** Findings to fix from the previous round. */
  defects: readonly string[] | undefined;
  /** The thread replies of the previous round, as text. */
  replies?: string;
}

function branchText(input: WriterInput): string {
  const { base, branch } = input;
  const closes = input.delivery === "traditional" ? "CD" : "the merge";
  const pushes =
    input.openPullUrl === undefined
      ? "The stage pushes each new commit as it appears and once more when you return."
      : `The branch has an open pull request (${input.openPullUrl}); the stage ` +
        "pushes only after a fresh Accept passes.";
  return [
    `Work on branch \`${branch}\`, which is checked out. The base branch is ` +
      `\`${base}\`; \`origin/${base}\` is its latest fetched head. When the branch ` +
      `is behind \`origin/${base}\`, rebase it onto \`origin/${base}\`.`,
    "Commit in coherent stages and leave no uncommitted changes. Do not push: the " +
      `stage holds the only credentials and pushes for you. ${pushes}`,
    `Never put a closing keyword for #${input.issue} (such as \`Closes #` +
      `${input.issue}\`) in a commit message: the Issue closes only after ${closes}.`,
  ].join("\n\n");
}

function list(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

export function writerSections(input: WriterInput): PromptSection[] {
  const task =
    input.defects !== undefined
      ? "Fix every defect below within the approved Shape, then return your result."
      : input.fix !== undefined
        ? "Fix what the fix reason below points at, within the approved Shape."
        : "Implement the approved Shape for the current Issue.";
  const sections: PromptSection[] = [
    { title: "Task", body: task },
    ...sourceSections(input.sources),
    deliveryModeSection(input.delivery, input.checks),
    { title: "Branch", body: branchText(input) },
  ];
  if (input.fix !== undefined) {
    sections.push({ title: "Fix reason", body: input.fix });
  }
  if (input.defects !== undefined) {
    sections.push({ title: "Defects", body: list(input.defects) });
  }
  if (input.replies !== undefined) {
    const body =
      "Return the full list of `replies` again, changed where needed.\n\n" +
      input.replies;
    sections.push({ title: "Thread replies proposed so far", body });
  }
  return sections;
}

export interface AcceptorInput {
  delivery: DeliveryMode;
  checks?: readonly string[];
  sources: DeliverSources;
  base: string;
  diff: string;
  /** The head an earlier Acceptor passed before the branch was rebased. */
  accepted?: RebasedFrom;
  fix: string | undefined;
  /** The replies proposed for the handed-over review threads, as text. */
  replies?: string;
}

/**
 * A head an Acceptor passed before a rebase, with the base commits it was rebased
 * over when no fix reason lists them (the base moved during the run).
 */
export interface RebasedFrom extends AcceptedHead {
  baseCommits?: string;
}

function acceptedText(accepted: RebasedFrom, base: string): string {
  const ranges = `${accepted.base}..${accepted.head} refs/remotes/origin/${base}..HEAD`;
  const text =
    `An earlier Acceptor passed head ${accepted.head}, based on ${accepted.base}. ` +
    `The branch has been rebased onto origin/${base} since. Compare the two with:\n\n` +
    fenced(`git range-diff ${ranges}`, "sh");
  const commits = accepted.baseCommits;
  return commits === undefined ? text : `${text}\n\n${commits}`;
}

export function acceptorSections(input: AcceptorInput): PromptSection[] {
  const sections: PromptSection[] = [
    {
      title: "Task",
      body: "Check the branch independently against the current Issue and its Shape.",
    },
    ...sourceSections(input.sources),
    deliveryModeSection(input.delivery, input.checks),
    {
      title: `Branch diff against origin/${input.base}`,
      body: fenced(input.diff, "diff"),
    },
  ];
  if (input.accepted !== undefined) {
    const body = acceptedText(input.accepted, input.base);
    sections.push({ title: "Accepted before the rebase", body });
  }
  if (input.fix !== undefined) {
    sections.push({ title: "Fix reason", body: input.fix });
  }
  if (input.replies !== undefined) {
    const body =
      "Each review thread the fix reason lists must be fixed by the diff or answered " +
      "by a correct reply below; anything else is a defect. The replies are posted " +
      `publicly after a pass.\n\n${input.replies}`;
    sections.push({ title: "Proposed thread replies", body });
  }
  return sections;
}
