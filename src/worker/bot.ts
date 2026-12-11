// The App's bot account, which the Nibfin Worker answers with each installation token.
import type { DurableObjectStorage } from "cloudflare:workers";
import { type Bot, botOf } from "./github-app.ts";
import type { GitHubDeps } from "./github.ts";
import { botKey } from "./keys.ts";

/**
 * The bot account of the App called `slug`. It is looked up once and kept in storage,
 * so later tokens and a restarted object reuse it; a different slug, as after renaming
 * the App, looks it up again. `token` is used for that lookup and is not kept.
 */
export async function keptBot(
  storage: DurableObjectStorage,
  deps: GitHubDeps,
  token: string,
  slug: string,
): Promise<Bot> {
  const kept = await storage.get<Bot & { slug: string }>(botKey);
  if (kept?.slug === slug) {
    return { login: kept.login, id: kept.id };
  }
  const bot = await botOf(deps, token, slug);
  await storage.put(botKey, { slug, ...bot });
  return bot;
}
