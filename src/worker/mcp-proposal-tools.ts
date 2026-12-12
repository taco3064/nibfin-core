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
import type { ImportCheck, Project, Version } from "./proposal/index.ts";
import { limits } from "./proposal/model.ts";
import type { RulePlace } from "./proposal/pages.ts";

/** The Proposal rule each refusal enforces. */
const rules: Record<string, string> = {
  PROPOSAL_INVALID: "R14.7, R14.8",
  PROPOSAL_VERSION_CONFLICT: "R14.9",
  PROJECT_READ_DENIED: "R14.6",
  PROJECT_WRITE_DENIED: "R14.6",
  REPO_ADMIN_REQUIRED: "R14.6",
  PROJECT_ACCESS_UNREADABLE: "R14.6",
  REPO_IN_PROJECT: "R14.5",
  PROJECT_REPOS_LIMIT: "R14.5",
  PROJECTS_LIMIT: "R14.5",
  PROJECT_LAST_REPO: "R14.5",
  PROJECT_NOT_EMPTY: "R14.12",
  IMPORT_PART_INVALID: "R14.12",
  IMPORT_NOT_STAGED: "R14.12",
  IMPORT_PART_OUT_OF_ORDER: "R14.12",
  IMPORT_STAGED_BY_ANOTHER: "R14.12",
  IMPORT_STAGING_CHANGED: "R14.12",
};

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
  const ask: Ask = (path, method, body) =>
    askInstallation(env, origin, shown.id, token, `/projects${path}`, method, body);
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

type Moved = Project & { repo: Project["repos"][number] };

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
        preview: `The project will have these repositories after ${next.repo.name} ` +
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

interface Written {
  version: number;
  rules: RulePlace[];
  missing: string[];
  next?: string;
}

/** The new version and its rules, read again and held to what the write answered. */
async function writtenBack(ask: Ask, project: string, written: Version) {
  const { n, added, changed, deleted } = written;
  const ids = [...added, ...changed, ...deleted];
  const { versions } = await ask(`/${project}/versions`, "POST", { from: n }) as
    { versions: Version[] };
  const found = await ask(`/${project}/read`, "POST", { version: n, ids }) as Written;
  const stored = versions.find((version) => version.n === n);
  const same = (version: Version) =>
    JSON.stringify([version.added, version.changed, version.deleted]) ===
    JSON.stringify([added, changed, deleted]);
  const gone = found.rules.some((rule) => deleted.includes(rule.id) && !rule.deleted);
  if (stored === undefined || !same(stored) || found.missing.length > 0 || gone) {
    throw unconfirmed("PROPOSAL", `Version ${n} reads back differently than written`);
  }
  const { rules: read, next } = found;
  return { version: n, added, changed, deleted, rules: read, next };
}

async function proposalEdit(context: ToolContext, token: string, args: Arguments) {
  const { installation, ask } = await chosen(context, token, args.org);
  const path = `/${args.project}/edits`;
  const body = { base: args.base, edits: args.edits };
  if (args.yes !== true) {
    const next = await ask(path, "POST", { ...body, preview: true }) as object;
    return toolResult({
      installation,
      ...next,
      preview: "These changes will be written as one new version.",
    });
  }
  const written = await ask(path, "POST", body) as Version;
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

/** The tool with the Proposal rule added to each refusal that enforces one. */
function ruled(tool: Tool): Tool {
  return {
    definition: tool.definition,
    check: tool.check,
    run: async (context, token, args) => {
      try {
        return await tool.run(context, token, args);
      } catch (error) {
        if (error instanceof WorkerError && Object.hasOwn(rules, error.code)) {
          const { status, code, message, details } = error;
          const rule = rules[code];
          throw new WorkerError(status, code, message, { ...details, rule });
        }
        throw error;
      }
    },
  };
}

const reading = { readOnlyHint: true } as const;
const changing = { readOnlyHint: false, destructiveHint: false } as const;
const removing = { readOnlyHint: false, destructiveHint: true } as const;

export const proposalTools: readonly Tool[] = [
  {
    definition: {
      name: "projects",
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
      description: `Renames a project. ${confirmRule}`,
      inputSchema: inputs({ project, name, org, yes }, ["project", "name"]),
      annotations: changing,
    },
    run: projectRename,
  },
  {
    definition: {
      name: "project_attach",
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
      description: "Writes one batch of changes to a Proposal as one new version. " +
        `${writingRules} ${idRules} ${editShapes} ${confirmRule}`,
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
      description: "The versions of a Proposal: who wrote each, when, and which rule " +
        "ids it added, changed and deleted.",
      inputSchema: inputs({
        project,
        from: { type: "integer", minimum: 1, description: "The first version listed" },
        org,
      }, ["project"]),
      annotations: reading,
    },
    run: page("versions", ["from"]),
  },
  {
    definition: {
      name: "proposal_diff",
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
        `imports the staged file. ${confirmRule}`,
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
].map((tool) => ruled(tool as Tool));
