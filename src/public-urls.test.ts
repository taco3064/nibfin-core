// The public addresses core ships: the production Worker at mcp.nibfin.com (plugin and
// Registry listing agree on it), the website at nibfin.com, and the Custom Domain
// declared only for the production environment of the Worker config.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

type Json = Record<string, unknown>;
type Servers = { mcpServers: Record<string, { url: string }> };
type Listing = {
  websiteUrl: string;
  icons: { src: string }[];
  remotes: { url: string }[];
};
type Scope = { route?: unknown; routes?: unknown; workers_dev?: unknown };
type Wrangler = Scope & { env: { staging: Scope; production: Scope } };

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const json = <T>(path: string) => JSON.parse(read(path)) as T;
const site = "https://nibfin.com/";
const mcp = "https://mcp.nibfin.com/mcp";

test("the plugin and the Registry listing connect to mcp.nibfin.com", () => {
  const servers = json<Servers>("plugin/.mcp.json").mcpServers;
  assert.deepEqual(Object.values(servers).map((server) => server.url), [mcp]);
  assert.equal(json<Listing>("src/worker/server.json").remotes[0]?.url, mcp);
});

test("the staging plugin stays on workers.dev", () => {
  const servers = json<Servers>("plugin-staging/.mcp.json").mcpServers;
  for (const server of Object.values(servers)) {
    assert.ok(new URL(server.url).hostname.endsWith(".workers.dev"));
  }
});

test("the listing and the plugin manifests link to nibfin.com", () => {
  const listing = json<Listing>("src/worker/server.json");
  assert.ok(listing.websiteUrl.startsWith(site));
  assert.ok(listing.icons[0]?.src.startsWith(site));

  for (const path of ["plugin", "plugin-station"]) {
    const manifest = json<Json>(`${path}/.claude-plugin/plugin.json`);

    const keys = ["homepage", "documentationUrl", "supportUrl", "privacyPolicyUrl"];

    for (const key of keys) {
      const value = manifest[key];
      if (value !== undefined) {
        assert.ok(typeof value === "string" && value.startsWith(site), `${path} ${key}`);
      }
    }
  }
});

test("only production declares the Custom Domain and keeps workers.dev", () => {
  const text = read("src/worker/wrangler.jsonc")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const config = JSON.parse(text) as Wrangler;
  assert.deepEqual(
    config.env.production.routes,
    [{ pattern: "mcp.nibfin.com", custom_domain: true }],
  );
  assert.equal(config.env.production.workers_dev, true);

  for (const scope of [config, config.env.staging]) {
    assert.equal(scope.route, undefined);
    assert.equal(scope.routes, undefined);
  }
});
