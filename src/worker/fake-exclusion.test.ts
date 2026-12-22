// A GitHub with one Issue, `o/r#7`, for the exclusion tests: its labels, events and
// comments change as the calls write them.
import type { GitHubDeps } from "./github.ts";

export const coreId = 99;
export const meId = 7;
export const bot = "nibfin[bot]";

const path = "/repos/o/r/issues/7";

export interface Sent {
  method: string;
  path: string;
  query: string;
  auth: string;
  body: unknown;
}

export class FakeGitHub implements GitHubDeps {
  labels = ["pending"];
  state = "open";
  events: object[] = [];
  comments: Record<string, unknown>[] = [];
  calls: Sent[] = [];
  waits: number[] = [];
  push = true;
  private clock = Date.parse("2026-11-28T00:00:00Z");
  private nextId = 100;
  /** Answers instead of the fake when it returns something. */
  override: (sent: Sent) => Response | undefined = () => undefined;

  now = () => this.clock;

  wait = (seconds: number) => {
    this.waits.push(seconds);
    return Promise.resolve();
  };

  /** Appends a comment, one minute after the last one unless `at` says. */
  add(userId: number, login: string, body: string, at?: string, updated?: string) {
    this.nextId += 1;
    this.clock += 60_000;
    const created = at ?? new Date(this.clock).toISOString();
    const id = this.nextId;
    this.comments.push({
      id,
      user: login === "" ? null : { id: userId, login },
      body,
      html_url: `https://github.com/o/r/issues/7#issuecomment-${id}`,
      created_at: created,
      updated_at: updated ?? created,
    });
    return id;
  }

  /** A comment of Nibfin's bot. */
  core(body: string, at?: string, updated?: string) {
    return this.add(coreId, bot, body, at, updated);
  }

  event(event: string, label: string, at: string) {
    this.events.push({ event, created_at: at, label: { name: label } });
  }

  posts(): unknown[] {
    return this.calls.filter((c) => c.method === "POST").map((c) => c.body);
  }

  writes(): string[] {
    return this.calls.filter((c) => c.method !== "GET")
      .map((c) => `${c.method} ${c.path.replace(path, "")}`);
  }

  fetch: typeof fetch = (input, init) => {
    const url = new URL(input as string);
    const sent: Sent = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.search,
      auth: new Headers(init?.headers).get("authorization") ?? "",
      body: init?.body === undefined ? undefined : JSON.parse(init.body as string),
    };
    this.calls.push(sent);
    return Promise.resolve(this.override(sent) ?? this.answer(sent, url));
  };

  private answer(sent: Sent, url: URL): Response {
    const ok = (data: unknown) => Response.json(data);
    const page = (list: object[]) => {
      const at = (Number(url.searchParams.get("page")) - 1) * 100;
      return ok(list.slice(at, at + 100));
    };
    switch (`${sent.method} ${sent.path}`) {
      case "GET /user":
        return ok({ id: meId, login: "me" });
      case "GET /app":
        return ok({ slug: "nibfin" });
      case "GET /repos/o/r":
        return ok({ full_name: "o/r", permissions: { push: this.push } });
      case `GET ${path}`:
        return ok({
          title: "Seven",
          html_url: "https://github.com/o/r/issues/7",
          state: this.state,
          labels: this.labels.map((name) => ({ name })),
        });
      case `GET ${path}/events`:
        return page(this.events);
      case `GET ${path}/comments`: {
        const since = url.searchParams.get("since");
        return page(since === null
          ? this.comments
          : this.comments.filter((c) =>
              Date.parse(c.updated_at as string) >= Date.parse(since)));
      }
      case `POST ${path}/comments`: {
        this.add(meId, "me", (sent.body as { body: string }).body);
        return ok(this.comments.at(-1));
      }
    }
    const label = `${path}/labels/`;
    if (sent.method === "DELETE" && sent.path.startsWith(label)) {
      const name = sent.path.slice(label.length);
      const had = this.labels.includes(name);
      this.labels = this.labels.filter((found) => found !== name);
      return had ? ok([]) : new Response("{}", { status: 404 });
    }
    return new Response("{}", { status: 404 });
  }
}
