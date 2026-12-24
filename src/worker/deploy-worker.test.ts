// The Worker's deploy entry point, .github/scripts/deploy-worker.sh, run in a copy of
// the repository layout with a fake docker and a fake wrangler. Nothing here reaches
// Cloudflare or a registry.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

const script = resolve(import.meta.dirname, "../../.github/scripts/deploy-worker.sh");
const commit = "a".repeat(40);
const other = "b".repeat(40);
const digest = `ghcr.io/acme/nibfin@sha256:${"0".repeat(64)}`;
const token = "CF-TOKEN-VALUE";

let root: string;

beforeEach(() => {
  const base = resolve(import.meta.dirname, "../../.test-tmp");
  mkdirSync(base, { recursive: true });
  root = mkdtempSync(join(base, "deploy-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const executable = (path: string, text: string) => {
  writeFileSync(path, `#!/bin/sh\nset -eu\n${text}`);
  chmodSync(path, 0o755);
};

interface Setup {
  /** The image's revision label, `build.json` commit and bundled commit. */
  label?: string;
  build?: string;
  bundled?: string;
  docker?: boolean;
  wrangler?: boolean;
}

/** A repository holding the script, and a `PATH` with only what the script needs. */
function repository(setup: Setup = {}) {
  const { label = commit, build = commit, bundled = commit } = setup;
  const bin = join(root, "bin");
  const image = join(root, "image");
  for (const dir of [bin, image, join(root, ".github/scripts")]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync(script, join(root, ".github/scripts/deploy-worker.sh"));
  writeFileSync(join(image, "build.json"), JSON.stringify({ build }));
  writeFileSync(join(image, "index.js"), `const build = "${bundled}";\n`);
  writeFileSync(join(image, "wrangler.jsonc"), "{}\n");
  for (const tool of ["cp", "dirname", "grep", "mkdir", "mktemp", "rm", "wc"]) {
    const found = ["/usr/bin", "/bin"].map((dir) => join(dir, tool)).find(existsSync);
    symlinkSync(found!, join(bin, tool));
  }
  symlinkSync(process.execPath, join(bin, "node"));
  if (setup.docker !== false) {
    executable(join(bin, "docker"), `
echo "$*" >> "${root}/docker.log"
case "$1" in
  create) echo container-1 ;;
  cp) cp -r "${image}" "$3" ;;
  image) echo "${label}" ;;
esac
`);
  }
  if (setup.wrangler !== false) {
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    executable(join(root, "node_modules/.bin/wrangler"), `
echo "$*" >> "${root}/wrangler.log"
test "$CLOUDFLARE_API_TOKEN" = "${token}"
test "$CLOUDFLARE_ACCOUNT_ID" = account-1
`);
  }
  return bin;
}

function deploy(
  args: string[],
  setup: Setup = {},
  env: Record<string, string> = {},
) {
  const bin = repository(setup);
  return spawnSync("/bin/sh", [join(root, ".github/scripts/deploy-worker.sh"), ...args], {
    encoding: "utf8",
    env: {
      PATH: bin,
      CLOUDFLARE_API_TOKEN: token,
      CLOUDFLARE_ACCOUNT_ID: "account-1",
      ...env,
    },
  });
}

const log = (name: string) => {
  const path = join(root, `${name}.log`);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
};

const leftovers = () => {
  const dir = join(root, ".wrangler");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("deploy-worker.sh", () => {
  for (const target of ["staging", "production", "preview"]) {
    it(`deploys the image's bundle and config to ${target}`, () => {
      const result = deploy([target, digest]);
      assert.equal(result.status, 0, result.stderr);
      const [deployed, ...more] = log("wrangler");
      assert.deepEqual(more, []);
      assert.match(deployed, new RegExp(`^deploy --config ${root}/\\.wrangler/deploy\\.` +
        `[^/]+/worker/wrangler\\.jsonc --env ${target} --no-bundle$`));
      const docker = log("docker");
      assert.equal(docker[0], `create ${digest}`);
      assert.match(docker[1], /^cp container-1:\/opt\/nibfin\/worker /);
      assert.equal(docker.at(-1), "rm container-1");
      assert.ok(result.stdout.includes(`${target} from ${digest}, commit ${commit}`));
      assert.ok(!`${result.stdout}${result.stderr}`.includes(token));
      assert.deepEqual(leftovers(), []);
    });
  }

  for (const [name, args] of [
    ["no arguments", []],
    ["another target", ["testing", digest]],
    ["a tag without a digest", ["staging", "ghcr.io/acme/nibfin:main"]],
    ["a short digest", ["staging", "ghcr.io/acme/nibfin@sha256:0000"]],
    ["an option as the image", ["staging", `--x@sha256:${"0".repeat(64)}`]],
    ["a second line", ["staging", `${digest}\nmore`]],
  ] as const) {
    it(`refuses ${name} before it runs anything`, () => {
      const result = deploy([...args]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /usage: deploy-worker\.sh/);
      assert.deepEqual([log("docker"), log("wrangler")], [[], []]);
    });
  }

  for (const variable of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    it(`names a missing ${variable}`, () => {
      const result = deploy(["staging", digest], {}, { [variable]: "" });
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`${variable} is not set`));
      assert.ok(!result.stderr.includes(token));
      assert.deepEqual([log("docker"), log("wrangler")], [[], []]);
    });
  }

  for (const [name, setup, message] of [
    ["without docker", { docker: false }, "docker is not installed"],
    ["without the repository's wrangler", { wrangler: false }, "run npm ci first"],
  ] as const) {
    it(`fails ${name}`, () => {
      const result = deploy(["staging", digest], setup);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(message), result.stderr);
      assert.deepEqual([log("docker"), log("wrangler")], [[], []]);
    });
  }

  for (const [name, setup] of [
    ["no revision label", { label: "" }],
    ["a label of another commit", { label: other }],
    ["a build.json of another commit", { build: other }],
    ["a bundle of another commit", { bundled: other }],
  ] as const) {
    it(`deploys nothing from an image with ${name}`, () => {
      const result = deploy(["production", digest], setup);
      assert.equal(result.status, 1, result.stdout);
      assert.deepEqual(log("wrangler"), []);
      assert.equal(log("docker").at(-1), "rm container-1");
      assert.deepEqual(leftovers(), []);
    });
  }
});
