// The routes of an installation's object for its projects and their Proposals, each
// under `/installations/{installation_id}/projects` and each asked with a user access
// token of the Nibfin App, which `index.ts` checks (Proposal R14.1, R14.6). A read of
// a Proposal answers one page (`pages.ts`). A change with `preview: true` writes
// nothing.
import { WorkerError } from "../http.ts";
import { importRoute, partRoute } from "./import-route.ts";
import {
  applyEdits,
  attachRepo,
  createProject,
  detachRepo,
  diffVersions,
  type Edit,
  exportMarkdown,
  listProjects,
  listVersions,
  previewEdits,
  type ProposalContext,
  readImpact,
  readProposal,
  renameProject,
  ruleStates,
  searchRules,
} from "./index.ts";
import { limits } from "./model.ts";
import {
  itemPage,
  markedPage,
  matchesPerPage,
  parseCursor,
  rulesIn,
  type SectionChoice,
  sectionPage,
  selectionOf,
  textPage,
  versionsWithin,
} from "./pages.ts";

/** The cap of an MCP message, so that any batch one holds fits. */
const maxBody = 64 * 1024;

type Body = Record<string, unknown>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function bodyOf(request: Request): Promise<Body> {
  const text = await request.text();
  if (text.length > maxBody) {
    const message = "The body is larger than the 64 KiB limit";
    throw new WorkerError(413, "BODY_TOO_LARGE", message);
  }
  let value: unknown;
  try {
    value = JSON.parse(text === "" ? "{}" : text);
  } catch {
    value = undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkerError(400, "BODY_INVALID", "The body is not a JSON object");
  }
  return value as Body;
}

function invalid(name: string): WorkerError {
  const message = `The field ${name} is missing or of the wrong type`;
  return new WorkerError(400, "ARGUMENT_INVALID", message);
}

function string(body: Body, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || value === "") {
    throw invalid(name);
  }
  return value;
}

function integer(body: Body, name: string): number {
  const value = body[name];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalid(name);
  }
  return value;
}

const optional = <T>(read: (body: Body, name: string) => T, body: Body, name: string) =>
  body[name] === undefined ? undefined : read(body, name);

function list<T>(
  body: Body,
  name: string,
  holds: (item: unknown) => boolean,
): T[] {
  const value = body[name];
  if (!Array.isArray(value) || !value.every(holds)) {
    throw invalid(name);
  }
  return value as T[];
}

const isChoice = (item: unknown) =>
  Number.isInteger(item) ||
  Number.isInteger((Object(item) as { position?: unknown }).position);

/** The cursor of the request, and the version it reads: the cursor's or the asked one. */
function placeOf(body: Body, selection?: string) {
  const version = optional(integer, body, "version");
  const text = optional(string, body, "cursor");
  const cursor = text === undefined ? undefined : parseCursor(text, version, selection);
  return { cursor, version: cursor?.version ?? version };
}

async function read(context: ProposalContext, id: string, body: Body) {
  const selection = selectionOf(body.sections, body.ids);
  const { cursor, version } = placeOf(body, selection);
  if (body.ids !== undefined && body.sections !== undefined) {
    throw invalid("ids, which does not go with sections,");
  }
  const found = await readProposal(context, id, version);
  if (body.ids === undefined) {
    const sections = body.sections === undefined
      ? undefined
      : list<SectionChoice>(body, "sections", isChoice);
    const page = sectionPage(found, found.version, sections, cursor);
    return { version: found.version, ...markedPage(page, selection) };
  }
  const ids = list<string>(body, "ids", (item) => typeof item === "string");
  const { rules, missing } = rulesIn(found, ids);
  const page = itemPage(rules, found.version, cursor?.item ?? 0);
  const { items, next } = markedPage(page, selection);
  return { version: found.version, rules: items, missing, next };
}

async function search(context: ProposalContext, id: string, body: Body) {
  const { cursor, version } = placeOf(body);
  const query = string(body, "query");
  const found = await searchRules(context, id, query, version);
  const { items, next } =
    itemPage(found.matches, found.version, cursor?.item ?? 0, matchesPerPage);
  return { version: found.version, matches: items, next };
}

async function exported(context: ProposalContext, id: string, body: Body) {
  const { cursor, version } = placeOf(body);
  const found = await readProposal(context, id, version);
  const page = textPage(exportMarkdown(found), found.version, cursor?.item ?? 0);
  return { version: found.version, ...page };
}

async function edits(context: ProposalContext, id: string, body: Body) {
  const base = integer(body, "base");
  const batch = list<Edit>(body, "edits", () => true);
  // Its entries are judged by the preview and the write, which list what is wrong.
  const impact = body.impact === undefined
    ? undefined
    : list<unknown>(body, "impact", () => true);
  return body.preview === true
    ? previewEdits(context, id, base, batch, impact)
    : applyEdits(context, id, base, batch, impact);
}

/** The version list, or with `version` the impact that version recorded. */
async function versions(context: ProposalContext, id: string, body: Body) {
  const { version } = placeOf(body);
  if (version === undefined) {
    const from = optional(integer, body, "from");
    return versionsWithin(await listVersions(context, id, from));
  }
  if (body.from !== undefined) {
    throw invalid("from, which does not go with version,");
  }
  return readImpact(context, id, version, optional(string, body, "cursor"));
}

/** The reads and changes of one project, by the last part of their path. */
const posts: Record<
  string,
  (context: ProposalContext, id: string, body: Body) => Promise<object>
> = {
  name: (context, id, body) =>
    renameProject(context, id, string(body, "name"), body.preview === true),
  read,
  search,
  edits,
  versions,
  diff: (context, id, body) =>
    diffVersions(context, id, integer(body, "from"), integer(body, "to")),
  export: exported,
};

/** The number from 1 to `most` that `text` writes, for the field `name`. */
function upTo(text: string | null, most: number, name: string): number {
  const value = /^[1-9][0-9]*$/.test(text ?? "") ? Number(text) : Infinity;
  if (value > most) {
    throw invalid(name);
  }
  return value;
}

const isAsked = (item: unknown) => {
  const { repo, ids } = Object(item) as { repo?: unknown; ids?: unknown };
  return Number.isInteger(repo) && Array.isArray(ids) &&
    ids.every((id) => typeof id === "string");
};

/**
 * The `proposals` of `POST /repos`, whose `rules` names rule ids by repository id:
 * publishing asks them together with the registrations, so that they take no
 * further subrequest.
 */
export async function ruleRoute(context: ProposalContext, request: Request) {
  const body = await bodyOf(request);
  return ruleStates(context,
    list<{ repo: number; ids: string[] }>(body, "rules", isAsked));
}

/**
 * The answer to a request on `path`, which starts with `/projects`; undefined for one
 * that is no endpoint.
 */
export async function projectRoute(
  context: ProposalContext,
  request: Request,
  path: string,
): Promise<object | undefined> {
  const { method } = request;
  if (path === "/projects") {
    if (method === "GET") {
      return { projects: await listProjects(context) };
    }
    if (method !== "POST") {
      return undefined;
    }
    const body = await bodyOf(request);
    const name = string(body, "name");
    return createProject(context, name, string(body, "repo"), body.preview === true);
  }
  const staging = /^\/projects\/([^/]+)\/import\/parts\/([^/]+)$/.exec(path);
  if (staging !== null) {
    const [, id, n] = staging;
    if (method !== "PUT" || !uuid.test(id)) {
      return undefined;
    }
    const of = upTo(new URL(request.url).searchParams.get("of"), limits.parts, "of");
    return partRoute(context, request, id, upTo(n, of, "part"), of);
  }
  const match = /^\/projects\/([^/]+)\/([a-z]+)$/.exec(path);
  if (match === null) {
    return undefined;
  }
  const [, id, action] = match;
  if (action === "repos" && (method === "PUT" || method === "DELETE")) {
    const body = await bodyOf(request);
    const change = method === "PUT" ? attachRepo : detachRepo;
    return change(context, id, string(body, "repo"), body.preview === true);
  }
  // Its body is the markdown itself, with its own size limit.
  if (method === "POST" && action === "import" && uuid.test(id)) {
    return importRoute(context, request, id);
  }
  if (method !== "POST" || !Object.hasOwn(posts, action)) {
    return undefined;
  }
  return posts[action](context, id, await bodyOf(request));
}
