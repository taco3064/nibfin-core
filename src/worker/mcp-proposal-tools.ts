// The MCP tools for projects and their Proposals (Proposal R14.3, R14.5–R14.9). Each
// asks the installation's object (`proposal/routes.ts`) with the signed-in user's own
// GitHub token. A tool that changes something previews it until it is called with
// `yes: true`, and then reads the result back (R5.21). The Worker checks structure
// only, so the writing rules reach the model through the descriptions here (R14.8).
import type { UserInstallation } from "./github-user.ts";
import { WorkerError } from "./http.ts";
import { askInstallation } from "./installation-object.ts";
import {
  type Arguments,
  chosenInstallation,
  confirmRule,
  inputs,
  named,
  org,
  type Tool,
  type ToolContext,
  toolResult,
  yes,
} from "./mcp-tools.ts";
import type { Impact } from "./proposal/impact.ts";
import type { ImportCheck, Project, Version } from "./proposal/index.ts";
import { limits } from "./proposal/model.ts";
import type { RulePlace } from "./proposal/pages.ts";
import { projectUnknown, repoUnlisted } from "./tool-scope.ts";

/** Asks the chosen installation about its projects. */
type Ask =
  (path: string, method?: string, body?: object | string) => Promise<unknown>;

interface Chosen {
  installation: ReturnType<typeof named>;
  ask: Ask;
}

async function chosen(
  context: ToolContext,
  token: string,
  asked: string | undefined,
): Promise<Chosen> {
  const shown: UserInstallation = await chosenInstallation(context, token, asked);
  const { env, origin } = context;
  const ask: Ask = async (path, method, body) => {
    try {
      return await askInstallation(
        env, origin, shown.id, token, `/projects${path}`, method, body);
    } catch (error) {
      // The object's refusals name no account; the account it was asked for is here.
      if (error instanceof WorkerError) {
        if (error.code === "PROJECT_UNKNOWN") {
          throw projectUnknown(shown);
        }
        const unlisted = error.details?.unlisted;
        if (error.code === "REPO_ADMIN_REQUIRED" && typeof unlisted === "string") {
          throw repoUnlisted(shown, unlisted);
        }
      }
      throw error;
    }
  };
  return { installation: named(shown), ask };
}

const shownProject = ({ id, name, repos, latest }: Project) =>
  ({ id, name, repos: repos.map((repo) => repo.name), latest });

async function listed(ask: Ask): Promise<Project[]> {
  return (await ask("") as { projects: Project[] }).projects;
}

function unconfirmed(what: "PROJECT" | "PROPOSAL", message: string): WorkerError {
  return new WorkerError(500, `${what}_NOT_CONFIRMED`, message);
}

/** The project `id` as the list shows it now, if `holds` is true of it. */
async function readBack(
  ask: Ask,
  id: string,
  holds: (project: Project) => boolean,
): Promise<Project> {
  const found = (await listed(ask)).find((project) => project.id === id);
  if (found === undefined) {
    throw unconfirmed("PROJECT",
      "The project is not listed to you, so the change cannot be read back");
  }
  if (!holds(found)) {
    throw unconfirmed("PROJECT", "The project reads back without the change");
  }
  return found;
}

async function projects(context: ToolContext, token: string, args: Arguments) {
  const { installation, ask } = await chosen(context, token, args.org);
  const found = await listed(ask);
  return toolResult({ installation, projects: found.map(shownProject) });
}

async function projectCreate(context: ToolContext, token: string, args: Arguments) {
  const { installation, ask } = await chosen(context, token, args.org);
  const body = { name: args.name, repo: args.repo };
  if (args.yes !== true) {
    const { name, repos } =
      await ask("", "POST", { ...body, preview: true }) as Project;
    return toolResult({
      installation,
      project: { name, repos: repos.map((repo) => repo.name) },
      preview: "This project will be created.",
    });
  }
  const made = await ask("", "POST", body) as Project;
  const found = await readBack(ask, made.id, (project) =>
    project.name === made.name &&
    made.repos.every(({ id }) => project.repos.some((repo) => repo.id === id)));
  return toolResult({ installation, project: shownProject(found) });
}

async function projectRename(context: ToolContext, token: string, args: Arguments) {
  const { installation, ask } = await chosen(context, token, args.org);
  const path = `/${args.project}/name`;
  const body = { name: args.name };
  if (args.yes !== true) {
    const next = await ask(path, "POST", { ...body, preview: true }) as Project;
    return toolResult({
      installation,
      project: shownProject(next),
      preview: "The project will have this name.",
    });
  }
  await ask(path, "POST", body);
  const found = await readBack(ask, args.project!, ({ name }) => name === args.name);
  return toolResult({ installation, project: shownProject(found) });
}

/** `unchanged` says that the repository already is as asked. */
type Moved = Project & { repo: Project["repos"][number]; unchanged?: true };

/** `project_attach` and `project_detach`. */
const projectRepos = (attach: boolean) =>
  async (context: ToolContext, token: string, args: Arguments) => {
    const { installation, ask } = await chosen(context, token, args.org);
    const path = `/${args.project}/repos`;
    const method = attach ? "PUT" : "DELETE";
    const body = { repo: args.repo };
    if (args.yes !== true) {
      const next = await ask(path, method, { ...body, preview: true }) as Moved;
      return toolResult({
        installation,
        project: next.id,
        repos: next.repos.map((repo) => repo.name),
        preview: next.unchanged === true
          ? `${next.repo.name} is ${attach ? "already" : "not"} in this project, ` +
            "so nothing will change."
          : `The project will have these repositories after ${next.repo.name} ` +
            `is ${attach ? "attached" : "detached"}.`,
      });
    }
    const { repo } = await ask(path, method, body) as Moved;
    const found = await readBack(ask, args.project!, ({ repos }) =>
      repos.some(({ id }) => id === repo.id) === attach);
    return toolResult({
      installation,
      project: found.id,
      repos: found.repos.map((item) => item.name),
    });
  };

/** A tool that answers one page of the project route `action`. */
const page = (action: string, fields: ReadonlyArray<keyof Arguments>) =>
  async (context: ToolContext, token: string, args: Arguments) => {
    const { installation, ask } = await chosen(context, token, args.org);
    const body = Object.fromEntries(fields.map((field) => [field, args[field]]));
    const answer = await ask(`/${args.project}/${action}`, "POST", body);
    return toolResult({ installation, ...answer as object });
  };

/** The answer to a write: the version, and the impact stored with it if any. */
type Written = Version & { recorded: Impact | null };

interface Read {
  version: number;
  rules: RulePlace[];
  missing: string[];
  next?: string;
}

/** The new version and its rules, read again and held to what the write answered. */
async function writtenBack(ask: Ask, project: string, written: Written) {
  const { n, added, changed, deleted, recorded } = written;
  const ids = [...added, ...changed, ...deleted];
  const { versions } = await ask(`/${project}/versions`, "POST", { from: n }) as
    { versions: Version[] };
  const found = await ask(`/${project}/read`, "POST", { version: n, ids }) as Read;
  const stored = versions.find((version) => version.n === n);
  const impact = await impactBack(ask, project, n);
  const same = (version: Version) =>
    JSON.stringify([version.added, version.changed, version.deleted]) ===
    JSON.stringify([added, changed, deleted]);
  const gone = found.rules.some((rule) => deleted.includes(rule.id) && !rule.deleted);
  const kept = JSON.stringify(impact.stored ?? null) === JSON.stringify(recorded);
  if (stored === undefined || !same(stored) || found.missing.length > 0 || gone ||
    !kept || stored.impact !== (recorded === null ? "not_needed" : "recorded")) {
    throw unconfirmed("PROPOSAL", `Version ${n} reads back differently than written`);
  }
  const { rules: read, next } = found;
  return {
    version: n,
    added,
    changed,
    deleted,
    rules: read,
    next,
    ...(recorded === null ? {} : { impact: recorded }),
  };
}

/** The impact of version `n`, all its pages read and joined. */
async function impactBack(ask: Ask, project: string, n: number) {
  let stored: Impact | undefined;
  let cursor: string | undefined;
  do {
    const page = await ask(`/${project}/versions`, "POST", { version: n, cursor }) as
      { repos?: Impact["repos"]; entries: Impact["entries"]; next?: string };
    // An impact that was not needed comes without repositories and entries.
    if (page.repos !== undefined) {
      stored = {
        repos: page.repos,
        entries: [...stored?.entries ?? [], ...page.entries],
      };
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return { stored };
}

async function proposalEdit(context: ToolContext, token: string, args: Arguments) {
  const { installation, ask } = await chosen(context, token, args.org);
  const path = `/${args.project}/edits`;
  const body = { base: args.base, edits: args.edits, impact: args.impact };
  if (args.yes !== true) {
    const next = await ask(path, "POST", { ...body, preview: true }) as
      { impact: { needed: boolean; complete?: boolean } };
    const open = next.impact.needed && next.impact.complete !== true;
    return toolResult({
      installation,
      ...next,
      preview: open
        ? "These changes cannot be written yet: the impact is incomplete or has " +
          "problems, and a write is refused until the missing pairs are answered " +
          "and the problems fixed."
        : "These changes will be written as one new version.",
    });
  }
  const written = await ask(path, "POST", body) as Written;
  const back = await writtenBack(ask, args.project!, written);
  return toolResult({ installation, state: "written", ...back });
}

/**
 * The argument of `import_proposal` that fits none of its three forms: the whole file,
 * one part of it, or the confirmed import of the staged parts.
 */
function checkImportArguments(
  { markdown, part, of, sha256, yes }: Arguments,
): string | undefined {
  if (sha256 !== undefined) {
    if (markdown !== undefined) {
      return "sha256";
    }
    if (part !== undefined || of !== undefined) {
      return part === undefined ? "of" : "part";
    }
    return yes === true ? undefined : "yes";
  }
  if (markdown === undefined) {
    return "markdown";
  }
  if (part === undefined) {
    return of === undefined ? undefined : "part";
  }
  if (of === undefined) {
    return "of";
  }
  if (part > of) {
    return "part";
  }
  return yes === true ? "yes" : undefined;
}

const importPreview = "This import becomes version 1 of the empty project. Its rule " +
  "ids are never renumbered afterwards.";

async function importProposal(
  context: ToolContext,
  token: string,
  args: Arguments,
) {
  const { installation, ask } = await chosen(context, token, args.org);
  // The schema requires `project`, and its pattern has made it safe in a path, as the
  // one of `sha256` has; `checkImportArguments` has held the other arguments together.
  const path = `/${args.project}/import`;
  if (args.sha256 !== undefined) {
    const answer = await ask(`${path}?staged=${args.sha256}`, "POST") as object;
    return toolResult({ installation, state: "imported", ...answer });
  }
  if (args.part !== undefined) {
    const answer = await ask(
      `${path}/parts/${args.part}?of=${args.of}`, "PUT", args.markdown) as object;
    return toolResult({
      installation,
      project: args.project,
      ...answer,
      preview: args.part < args.of!
        ? "The part is staged and the project is unchanged."
        : `The parts are staged and the project is unchanged. ${importPreview} To ` +
          "import, call with `yes: true` and this `sha256`, without `markdown`.",
    });
  }
  if (args.yes !== true) {
    const { sections, rules, deleted, added } =
      await ask(`${path}?check=1`, "POST", args.markdown) as ImportCheck;
    return toolResult({
      installation,
      project: args.project,
      sections,
      rules,
      deleted,
      added,
      preview: importPreview,
    });
  }
  const answer = await ask(path, "POST", args.markdown) as object;
  return toolResult({ installation, state: "imported", ...answer });
}

const project = {
  type: "string",
  pattern: "^[A-Za-z0-9-]+$",
  description: "The project's id, as `projects` lists it",
} as const;

const repo = {
  type: "string",
  minLength: 1,
  description: "The repository as <owner>/<name>",
} as const;

const name = {
  type: "string",
  minLength: 1,
  description: "The project's name, one line",
} as const;

const version = {
  type: "integer",
  minimum: 0,
  description: "The version to read; the latest one without it",
} as const;

const cursor = {
  type: "string",
  minLength: 1,
  description: "The `next` of the page before, to read the page after it; send " +
    "the other arguments of that call again with it",
} as const;

const writingRules = "Write the Proposal by these rules: one verifiable rule per " +
  "bullet; a rule sentence says only what should be; reasons and the history of " +
  "decisions go in the section's records; no test marks.";

const idRules = "Rule ids are issued by the Worker: add a rule without an id. An " +
  "edited rule keeps its id, and a deleted rule stays, marked deleted. `base` is the " +
  "version you read; a newer one refuses the write.";

const editShapes = "Each edit is one of: " +
  "{kind:\"addSection\", number: integer|null, title, at?}; " +
  "{kind:\"editSection\", section, number?, title?, blocks?, records?}; " +
  "{kind:\"removeSection\", section}; " +
  "{kind:\"addRule\", section, text, at?}; " +
  "{kind:\"editRule\", id, text}; " +
  "{kind:\"deleteRule\", id}; " +
  "{kind:\"addRecord\", section, block: {kind:\"text\", text} or " +
  "{kind:\"code\", info, text}, at?}. " +
  "`section` is the section's position in the list, from 0, and `at` a position in " +
  "the list added to, both as the earlier edits of the batch left them. The `blocks` " +
  "of a section name each of its rules once as {kind:\"rule\", id}.";

const impactRules = "When the project has two or more repositories and the batch " +
  "adds, changes or deletes rules, give `impact`: entries {rules, repos, change, " +
  "reason}. Together the entries answer every pair of such a rule and a repository " +
  "of the project exactly once; several rules or repositories may share one entry " +
  "when they share the reason. Name a new rule by the id the preview shows, and a " +
  "repository by the name the preview shows. A repository must change (`change: " +
  "true`) when its code, tests, documentation or settings have to follow the " +
  "rule; a repository that holds only the project's tests counts as well. Look at " +
  "each repository before answering instead of guessing from its name. The preview " +
  "lists the pairs still missing and what is wrong with the impact; a write is " +
  "refused until it is complete. No impact is needed for a project with one " +
  "repository, for a batch that changes no rule, or for the first version.";

const announced = "After a version is saved, Nibfin sends the repository_dispatch " +
  "event nibfin-proposal-updated to every repository of the project, which can start " +
  "workflows there that listen for it.";

const reading = { readOnlyHint: true } as const;
const changing = { readOnlyHint: false, destructiveHint: false } as const;
const removing = { readOnlyHint: false, destructiveHint: true } as const;

export const proposalTools: readonly Tool[] = [
  {
    definition: {
      name: "projects",
      title: "List projects",
      description: "The projects of an installation that you can read, each with its " +
        "repositories and the latest version of its Proposal.",
      inputSchema: inputs({ org }),
      annotations: reading,
    },
    run: projects,
  },
  {
    definition: {
      name: "project_create",
      title: "Create project",
      description: "Creates a project with its first repository; needs admin of the " +
        `repository. ${writingRules} ${confirmRule}`,
      inputSchema: inputs({ name, repo, org, yes }, ["name", "repo"]),
      annotations: changing,
    },
    run: projectCreate,
  },
  {
    definition: {
      name: "project_rename",
      title: "Rename project",
      description: `Renames a project. ${confirmRule}`,
      inputSchema: inputs({ project, name, org, yes }, ["project", "name"]),
      annotations: changing,
    },
    run: projectRename,
  },
  {
    definition: {
      name: "project_attach",
      title: "Attach repository to project",
      description: "Adds a repository to a project; needs admin of the repository. " +
        confirmRule,
      inputSchema: inputs({ project, repo, org, yes }, ["project", "repo"]),
      annotations: changing,
    },
    run: projectRepos(true),
  },
  {
    definition: {
      name: "project_detach",
      title: "Detach repository from project",
      description: "Takes a repository out of a project; needs admin of the " +
        `repository. ${confirmRule}`,
      inputSchema: inputs({ project, repo, org, yes }, ["project", "repo"]),
      annotations: removing,
    },
    run: projectRepos(false),
  },
  {
    definition: {
      name: "proposal_read",
      title: "Read Proposal",
      description: "One page of a project's Proposal: its sections, the chosen " +
        "sections, or the rules of the given ids. For the rest, call again with `next` " +
        "as `cursor` and with the same `sections` or `ids`.",
      inputSchema: inputs({
        project,
        version,
        sections: {
          type: "array",
          maxItems: 100,
          items: {
            anyOf: [
              { type: "integer" },
              {
                type: "object",
                properties: { position: { type: "integer" } },
                required: ["position"],
              },
            ],
          },
          description: "Section numbers, or {position} for a section without one",
        },
        ids: {
          type: "array",
          maxItems: 500,
          items: { type: "string" },
          description: "Rule ids, such as R5.12; not together with `sections`",
        },
        cursor,
        org,
      }, ["project"]),
      annotations: reading,
    },
    run: page("read", ["version", "sections", "ids", "cursor"]),
  },
  {
    definition: {
      name: "proposal_search",
      title: "Search Proposal",
      description: "The rules whose text holds the query, whatever its case, deleted " +
        "rules included and marked.",
      inputSchema: inputs({
        project,
        query: { type: "string", minLength: 1, description: "The text to look for" },
        version,
        cursor,
        org,
      }, ["project", "query"]),
      annotations: reading,
    },
    run: page("search", ["query", "version", "cursor"]),
  },
  {
    definition: {
      name: "proposal_edit",
      title: "Edit Proposal",
      description: "Writes one batch of changes to a Proposal as one new version. " +
        `${writingRules} ${idRules} ${editShapes} ${impactRules} ${announced} ` +
        confirmRule,
      inputSchema: inputs({
        project,
        base: {
          type: "integer",
          minimum: 0,
          description: "The version the edits were made from",
        },
        edits: {
          type: "array",
          maxItems: 100,
          items: {
            type: "object",
            properties: { kind: { type: "string" } },
            required: ["kind"],
          },
          description: "The changes, applied in order",
        },
        impact: {
          type: "array",
          maxItems: 2000,
          items: {
            type: "object",
            properties: {
              rules: {
                type: "array",
                items: { type: "string" },
                description: "Rule ids the batch adds, changes or deletes",
              },
              repos: {
                type: "array",
                items: { type: "string" },
                description: "Repositories of the project, as the preview names them",
              },
              change: {
                type: "boolean",
                description: "Whether these repositories must change for these rules",
              },
              reason: { type: "string", description: "Why, in plain words" },
            },
            required: ["rules", "repos", "change", "reason"],
          },
          description: "The impact of the batch on each repository of the project",
        },
        org,
        yes,
      }, ["project", "base", "edits"]),
      annotations: removing,
    },
    run: proposalEdit,
  },
  {
    definition: {
      name: "proposal_versions",
      title: "List Proposal versions",
      description: "The versions of a Proposal: who wrote each, when, which rule " +
        "ids it added, changed and deleted, and whether it recorded an impact. With " +
        "`version`, that version's impact on the repositories, one page at a time: " +
        "recorded, not needed, or not recorded for a version written before impacts.",
      inputSchema: inputs({
        project,
        from: { type: "integer", minimum: 1, description: "The first version listed" },
        version: {
          type: "integer",
          minimum: 1,
          description: "The version whose impact to read; not together with `from`",
        },
        cursor,
        org,
      }, ["project"]),
      annotations: reading,
    },
    run: page("versions", ["from", "version", "cursor"]),
  },
  {
    definition: {
      name: "proposal_diff",
      title: "Compare Proposal versions",
      description: "What differs between two versions of a Proposal, with the rule " +
        "texts before and after as far as one answer holds them.",
      inputSchema: inputs({
        project,
        from: { type: "integer", minimum: 0, description: "The older version" },
        to: { type: "integer", minimum: 0, description: "The newer version" },
        org,
      }, ["project", "from", "to"]),
      annotations: reading,
    },
    run: page("diff", ["from", "to"]),
  },
  {
    definition: {
      name: "proposal_export",
      title: "Export Proposal",
      description: "One slice of a Proposal's markdown export. The `markdown` of all " +
        "slices, joined in order by following `next`, is the export.",
      inputSchema: inputs({ project, version, cursor, org }, ["project"]),
      annotations: reading,
    },
    run: page("export", ["version", "cursor"]),
  },
  {
    definition: {
      name: "import_proposal",
      title: "Import Proposal",
      description: "Imports an existing Proposal, given in Nibfin's markdown export " +
        "format, into an empty project, keeping its rule ids, gaps, deleted marks, " +
        "text without ids and records. Read the source yourself and convert any other " +
        "format to the export format first. There are three forms of a call. (1) The " +
        "whole file as `markdown`, previewed without `yes` and imported with it. (2) " +
        "For a file over 32 KiB, one part of it as `markdown` with `part` and `of`, " +
        "in order from part 1 and never with `yes`: each part is at most 32 KiB and " +
        "ends at a line end, a part is only staged and the project is unchanged, and " +
        "the last part answers the preview and the `sha256` of the whole file. (3) " +
        "After that preview, `yes: true` with that `sha256` and no `markdown` " +
        `imports the staged file. ${announced} ${confirmRule}`,
      inputSchema: inputs({
        org,
        project: {
          type: "string",
          pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
          description: "The id of the empty project",
        },
        markdown: {
          type: "string",
          minLength: 1,
          description: "The whole file: `## <n>. <title>` or `## <title>` headings, " +
            "rules as `- R<n>.<m> <text>` or `- R<n>.<m> (deleted) <text>`, " +
            "paragraphs and code blocks parted by one blank line, and records between " +
            "`<details>`, `<summary>Records</summary>` and `</details>`. With " +
            "`part`, only that part of the file",
        },
        part: {
          type: "integer",
          minimum: 1,
          maximum: limits.parts,
          description: "The number of this part, from 1",
        },
        of: {
          type: "integer",
          minimum: 1,
          maximum: limits.parts,
          description: "How many parts the file has",
        },
        sha256: {
          type: "string",
          pattern: "^[0-9a-f]{64}$",
          description: "The `sha256` the last part answered, to import the staged " +
            "file",
        },
        yes,
      }, ["project"]),
      annotations: changing,
    },
    check: checkImportArguments,
    run: importProposal,
  },
];
