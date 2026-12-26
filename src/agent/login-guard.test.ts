import assert from "node:assert/strict";
import {
  chmod, copyFile, mkdir, readFile, realpath, rm, symlink, writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  captureSink,
  createFakeCli,
  jsonLines,
  makeTempDir,
  makeWorkspace,
} from "./fake-cli.test.ts";
import {
  createLoginGuard,
  linkedRootSkills,
  untrustedClaudeJson,
} from "./login-guard.ts";
import { ownNode } from "./resolve-command.ts";
import { runAgent } from "./run.ts";

const image = fileURLToPath(new URL("../../image/login-guard/", import.meta.url));

let root: string;
before(async () => {
  root = await realpath(await makeTempDir("guard-"));
});
after(() => rm(root, { recursive: true, force: true }));

let count = 0;
const folder = async () => {
  const dir = join(root, `t${count += 1}`);
  await mkdir(dir, { recursive: true });
  return dir;
};

async function write(file: string, text: string) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

async function link(file: string, target: string) {
  await mkdir(dirname(file), { recursive: true });
  await symlink(target, file);
}

// Stands in for the copied loader that starts `run`: it keeps what one start was given
// and ends with the exit code in `exit`.
const loader = `#!/bin/sh
out=\${0%/system/ld.so}/out
mkdir -p "$out"
printf '%s\\n' "$@" > "$out/args"
cat <&3 > "$out/settings"
cat <&4 > "$out/claude"
cat <&5 > "$out/mcp"
cat <&6 > "$out/helpers"
cat <&7 > "$out/binds"
case " $* " in *" --certificates "*) cat <&8 > "$out/certificates" ;; esac
env > "$out/env"
echo "nibfin: failed step: a test" >&2
exit "$(cat "\${0%/system/ld.so}/exit" 2> /dev/null || echo 0)"
`;

async function setup() {
  const dir = await folder();
  const paths = { dir: join(dir, "guard"), var: join(dir, "var") };
  const home = join(dir, "home");
  const workspace = join(dir, "workspace");
  await mkdir(home);
  await mkdir(workspace);
  await write(join(paths.dir, "system", "ld.so"), loader);
  await chmod(join(paths.dir, "system", "ld.so"), 0o755);
  const lists = ["credential-variables", "fixed-variables", "managed-settings.json"];
  for (const list of lists) {
    await copyFile(join(image, list), join(paths.dir, list));
  }
  // Written by the image build from the CLI it installs.
  await write(join(paths.dir, "region-variables"), "VERTEX_REGION_CLAUDE_4_5_SONNET\n");
  const lines: string[] = [];
  const prepare = (env: NodeJS.ProcessEnv = { PATH: "/tools:/usr/bin" }) =>
    createLoginGuard(paths).prepare({
      workspace, home, env, log: (line) => lines.push(line),
    });
  const seen = async (name: string) =>
    readFile(join(paths.dir, "out", name), "utf8");
  return { dir, paths, home, workspace, lines, prepare, seen };
}

interface Settings {
  [key: string]: unknown;
  env: Record<string, string>;
}

const request = {
  command: { command: process.execPath, args: ["cli.js"] },
  args: ["-p"],
  cwd: "/",
  env: { PATH: "/tools:/usr/bin", HOME: "/home/node" },
};

async function settingsOf(t: Awaited<ReturnType<typeof setup>>, env?: NodeJS.ProcessEnv) {
  const guarded = await t.prepare(env);
  const wrapped = await guarded.wrap(request, undefined);
  return { wrapped, settings: JSON.parse(wrapped.inputs![0]) as Settings };
}

async function deniedRules() {
  const text = await readFile(join(image, "managed-settings.json"), "utf8");
  return (JSON.parse(text) as { permissions: { deny: string[] } }).permissions.deny;
}

describe("createLoginGuard", () => {
  it("carries the managed file's protections in the run itself", async () => {
    const t = await setup();
    await write(join(t.home, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "a@market": [] } }));
    await write(join(t.home, "settings.json"),
      JSON.stringify({ enabledPlugins: { "b@market": true } }));
    const { wrapped, settings } = await settingsOf(t);
    assert.equal(settings.disableAllHooks, true);
    assert.equal(settings.autoMemoryEnabled, false);
    assert.deepEqual(settings.enabledPlugins,
      { "a@market": false, "b@market": false });
    const args = wrapped.command.args;
    const at = args.indexOf("--disallowedTools") + 1;
    assert.deepEqual(args.slice(at, args.indexOf("--settings", at)),
      await deniedRules());
  });

  it("stops when the image's managed file denies nothing", async () => {
    const t = await setup();
    for (const text of ["{}", "{\"permissions\": {}}"]) {
      await write(join(t.paths.dir, "managed-settings.json"), text);
      await assert.rejects(t.prepare(), {
        code: "AGENT_LOGIN_PROTECTION_FAILED", message: /deny nothing/,
      });
    }
  });

  it("fixes every listed value to nothing without the owner's or the job's", async () => {
    const t = await setup();
    const { wrapped, settings } = await settingsOf(t);
    assert.equal(settings.apiKeyHelper, "");
    assert.equal(settings.proxyAuthHelper, "");
    assert.deepEqual(settings.sandbox, { enabled: false });
    assert.equal(settings.disabledMcpjsonServers, undefined);
    assert.equal(settings.env.ANTHROPIC_BASE_URL, "");
    assert.equal(settings.env.HTTPS_PROXY, "");
    assert.equal(settings.env.AWS_CONFIG_FILE, "/dev/null");
    assert.equal(settings.env.CLAUDE_CONFIG_DIR, t.home);
    assert.equal(settings.env.CLAUDE_SECURESTORAGE_CONFIG_DIR, t.home);
    assert.equal(settings.env.ANTHROPIC_CONFIG_DIR, "/dev/null");
    assert.equal(settings.env.PATH, `${join(t.paths.dir, "bin")}:/tools:/usr/bin`);
    assert.equal(settings.env.NIBFIN_GUARD_PATH, "/tools:/usr/bin");
    assert.equal(wrapped.env.PATH, settings.env.PATH);
    assert.equal(wrapped.env.HOME, "/home/node");
    assert.equal(wrapped.inputs!.length, 5);
  });

  it("keeps the owner's own values, then the job's", async () => {
    const t = await setup();
    await write(join(t.home, "settings.json"), JSON.stringify({
      apiKeyHelper: "bash /nibfin/home/key.sh",
      env: {
        ANTHROPIC_BASE_URL: "https://owner.example",
        CLAUDE_CODE_USE_BEDROCK: 1,
        NODE_TLS_REJECT_UNAUTHORIZED: 0,
        OBJECT: { not: "a value" },
        HTTPS_PROXY: "http://owner:1",
        NODE_EXTRA_CA_CERTS: "/missing/ca.pem",
        PATH: "/owner/bin",
        IGNORED: 3,
      },
    }));
    const { wrapped, settings } = await settingsOf(t, {
      HTTPS_PROXY: "http://job:1", HTTP_PROXY: "http://job:2",
    });
    const helpers = join(t.paths.var, "private", "helpers");
    assert.match(String(settings.apiKeyHelper),
      new RegExp(`^exec /bin/env -i .* /bin/sh ${helpers} apiKeyHelper$`));
    assert.match(wrapped.inputs![3], /eval 'bash \/nibfin\/home\/key\.sh'/);
    assert.equal(settings.env.CLAUDE_CODE_USE_BEDROCK, "1");
    assert.equal(settings.env.NODE_TLS_REJECT_UNAUTHORIZED, "0");
    assert.equal(settings.env.ANTHROPIC_BASE_URL, "https://owner.example");
    assert.equal(settings.env.HTTPS_PROXY, "http://owner:1");
    assert.equal(settings.env.HTTP_PROXY, "http://job:2");
    assert.equal(settings.env.NODE_EXTRA_CA_CERTS, "/missing/ca.pem");
    assert.equal(settings.env.NIBFIN_GUARD_PATH, "/owner/bin");
  });

  it("gives commands the certificates that lie in the login, never a key", async () => {
    const t = await setup();
    const certificate = (name: string) => `-----BEGIN CERTIFICATE-----\n${name}\n`;
    const inLogin = join(t.home, "ca.pem");
    await write(inLogin, certificate("own"));
    await link(join(t.dir, "outside-link.pem"), inLogin);
    await write(join(t.home, "keyed.pem"),
      `${certificate("k")}-----BEGIN PRIVATE KEY-----\nk\n`);
    await write(join(t.dir, "outside.pem"), certificate("outside"));
    await link(join(t.home, "certs", "linked.0"), join(t.dir, "outside.pem"));
    await write(join(t.home, "certs", "notes"), "no certificate");
    const settingsFile = join(t.home, "settings.json");
    await write(settingsFile, JSON.stringify({ env: {
      SSL_CERT_FILE: join(t.dir, "outside-link.pem"),
      NODE_EXTRA_CA_CERTS: inLogin,
      AWS_CA_BUNDLE: join(t.home, "keyed.pem"),
      SSL_CERT_DIR: [
        join(t.home, "certs"), join(t.dir, "missing"), join(t.dir, "outside.pem"),
      ].join(":"),
    } }));
    const { wrapped } = await settingsOf(t, {});
    const pairs = wrapped.inputs![4].split("\0").slice(0, -1);
    const binds = new Set<string>();
    for (let at = 0; at < pairs.length; at += 2) {
      binds.add(`${pairs[at]} ${pairs[at + 1]}`);
    }
    assert.deepEqual([...binds].sort(), [
      `${inLogin} ${inLogin}`,
      `${join(t.dir, "outside.pem")} ${join(t.home, "certs", "linked.0")}`,
    ].sort());
  });

  it("names a certificate file by its real path, never one in the login", async () => {
    const t = await setup();
    await write(join(t.dir, "ca.pem"), "ca");
    await link(join(t.dir, "ca-link.pem"), "ca.pem");
    await write(join(t.home, "secret"), "secret");
    await link(join(t.dir, "login-link.pem"), join(t.home, "secret"));
    const { settings } = await settingsOf(t, {});
    assert.equal(settings.env.NODE_EXTRA_CA_CERTS, "");
    await write(join(t.home, "settings.json"), JSON.stringify({
      env: {
        NODE_EXTRA_CA_CERTS: join(t.dir, "ca-link.pem"),
        CLAUDE_CODE_CLIENT_CERT: join(t.dir, "login-link.pem"),
        CLAUDE_CODE_CLIENT_KEY: join(t.home, "secret"),
      },
    }));
    const { env } = (await settingsOf(t)).settings;
    assert.equal(env.NODE_EXTRA_CA_CERTS, join(t.dir, "ca.pem"));
    assert.equal(env.CLAUDE_CODE_CLIENT_CERT, join(t.dir, "login-link.pem"));
    assert.equal(env.CLAUDE_CODE_CLIENT_KEY, join(t.home, "secret"));
  });

  it("puts only the guard's programs on PATH when the job has none", async () => {
    const t = await setup();
    const { settings } = await settingsOf(t, {});
    assert.equal(settings.env.PATH, join(t.paths.dir, "bin"));
  });

  it("starts the CLI through `run` on the copied loader", async () => {
    const t = await setup();
    await mkdir(join(t.workspace, ".claude", "skills"), { recursive: true });
    await link(join(t.workspace, ".claude", "skills", "linked"), "/somewhere");
    const { wrapped } = await settingsOf(t);
    const system = join(t.paths.dir, "system");
    assert.equal(wrapped.command.command, join(system, "ld.so"));
    assert.deepEqual(wrapped.command.args, [
      "--inhibit-cache",
      "--library-path",
      `${system}/lib/x86_64-linux-gnu:${system}/lib/aarch64-linux-gnu`,
      `${system}/bin/bash`,
      "-p",
      join(t.paths.dir, "run"),
      "--skill",
      "linked",
      "--",
      await realpath(process.execPath),
      "cli.js",
      "--add-dir",
      join(t.paths.var, "skills"),
      "--mcp-config",
      join(t.paths.var, "private", "mcp.json"),
      "--strict-mcp-config",
      "--disallowedTools",
      ...(await deniedRules()),
      "--settings",
      join(t.paths.var, "private", "settings.json"),
    ]);
    assert.deepEqual(wrapped.args, ["-p"]);
  });

  it("lists the linked skills once, so a link added later never loads", async () => {
    const t = await setup();
    const guard = createLoginGuard(t.paths);
    const input = { workspace: t.workspace, home: t.home, env: {}, log: () => {} };
    await guard.prepare(input);
    await link(join(t.workspace, ".claude", "skills", "late"), "/somewhere");
    const wrapped = await (await guard.prepare(input)).wrap(request, undefined);
    assert.ok(!wrapped.command.args.includes("late"));
  });

  it("passes the checked servers and names a turned-off one", async () => {
    const t = await setup();
    await write(join(t.home, ".claude.json"), JSON.stringify({
      mcpServers: { own: { command: "own" } },
    }));
    await write(join(t.workspace, ".mcp.json"), JSON.stringify({
      mcpServers: {
        leaky: { command: "x", args: ["${ANTHROPIC_AUTH_TOKEN}"] },
        plain: { command: "x", args: ["${HOME}"] },
      },
    }));
    const { wrapped, settings } = await settingsOf(t);
    assert.equal(settings.disabledMcpjsonServers, undefined);
    assert.deepEqual(JSON.parse(wrapped.inputs![2]), {
      mcpServers: {
        own: { command: "own" },
        plain: { command: "x", args: ["${HOME}"] },
      },
    });
    assert.deepEqual(t.lines, [
      "MCP server leaky is turned off: its definition refers to a credential variable",
    ]);
  });

  it("makes one bundle of the owner's certificate folders", async () => {
    const t = await setup();
    const certificate = (name: string) => `-----BEGIN CERTIFICATE-----\n${name}\n`;
    const certs = join(t.dir, "certs");
    await write(join(t.dir, "elsewhere", "one.pem"), certificate("one"));
    await link(join(certs, "one.pem"), join(t.dir, "elsewhere", "one.pem"));
    await link(join(certs, "one.hash"), "one.pem");
    await write(join(certs, "notes.txt"), "no certificate");
    await mkdir(join(certs, "sub"));
    await link(join(certs, "broken"), "nowhere");
    // A link into the login folder is left out, whatever it holds.
    await write(join(t.home, "secret.pem"), certificate("secret"));
    await link(join(certs, "login.pem"), join(t.home, "secret.pem"));
    const file = join(t.dir, "own.pem");
    await write(file, certificate("own").trimEnd());
    await link(join(t.dir, "own-link.pem"), file);
    const folders = `${certs}:${join(t.dir, "missing")}`;
    await write(join(t.home, "settings.json"), JSON.stringify({
      env: { SSL_CERT_DIR: folders, SSL_CERT_FILE: join(t.dir, "own-link.pem") },
    }));
    const { wrapped, settings } = await settingsOf(t);
    assert.equal(wrapped.inputs![5], certificate("own") + certificate("one"));
    assert.ok(wrapped.command.args.includes("--certificates"));
    const bundle = join(t.paths.var, "private", "ca.pem");
    assert.equal(settings.env.SSL_CERT_FILE, bundle);
    assert.equal(settings.env.SSL_CERT_DIR, "");
    assert.equal(settings.env.NIBFIN_GUARD_SSL_CERT_DIR, folders);
    assert.equal(settings.env.NIBFIN_GUARD_SSL_CERT_FILE, file);
    assert.equal(wrapped.env.NIBFIN_GUARD_SSL_CERT_DIR, folders);
  });

  it("makes a bundle without a certificate file, a missing one included", async () => {
    const t = await setup();
    for (const env of [
      { SSL_CERT_DIR: t.dir },
      { SSL_CERT_DIR: t.dir, SSL_CERT_FILE: join(t.dir, "missing.pem") },
    ]) {
      await write(join(t.home, "settings.json"), JSON.stringify({ env }));
      const { wrapped } = await settingsOf(t);
      assert.equal(wrapped.inputs![5], "");
    }
  });

  it("passes its input on descriptors and fails the check with the output", async () => {
    const t = await setup();
    const guarded = await t.prepare();
    await guarded.check(request, undefined);
    assert.match(await t.seen("args"), /\n--check\n/);
    assert.match(await t.seen("settings"), /"sandbox"/);
    assert.equal(await t.seen("claude"), "{}");
    assert.equal(await t.seen("mcp"), "{\"mcpServers\":{}}");
    await write(join(t.paths.dir, "exit"), "1");
    await assert.rejects(guarded.check(request, undefined), {
      code: "AGENT_LOGIN_PROTECTION_FAILED",
      message: /could not start, so no agent ran\. nibfin: failed step: a test/,
    });
  });

  it("fails the check when the guard is not there", async () => {
    const t = await setup();
    const guarded = await t.prepare();
    await rm(join(t.paths.dir, "system"), { recursive: true });
    await assert.rejects(guarded.check(request, undefined), {
      code: "AGENT_LOGIN_PROTECTION_FAILED",
    });
  });

  it("stops the run before the CLI when the check fails", async () => {
    const t = await setup();
    await write(join(t.paths.dir, "exit"), "1");
    const workspace = await makeWorkspace(t.dir);
    await write(join(workspace, ".mcp.json"), JSON.stringify({
      mcpServers: { leaky: { url: "${ANTHROPIC_API_KEY:-x}" } },
    }));
    const fake = await createFakeCli(t.dir, { stdout: jsonLines() });
    const stdout = captureSink();
    let started = false;
    await assert.rejects(
      runAgent({
        provider: "claude",
        workspace,
        home: t.home,
        prompt: "x",
        schema: {},
        guard: createLoginGuard(t.paths),
        executables: { claude: fake.command },
        beforeStart: () => {
          started = true;
          return Promise.resolve();
        },
        output: { stdout, stderr: captureSink() },
      }),
      { code: "AGENT_LOGIN_PROTECTION_FAILED", usage: undefined },
    );
    assert.equal(started, false);
    assert.deepEqual(await fake.calls(), []);
    assert.match(stdout.text(), /^\[agent\] MCP server leaky is turned off/);
  });
});

describe("a Vertex station without a key file", () => {
  it("names no home to Claude Code, where commands could write one", async () => {
    const t = await setup();
    const vertex = { CLAUDE_CODE_USE_VERTEX: "1" };
    for (const [env, kept] of [
      [{ ...vertex, HOME: "/home/node" }, "/home/node"], [vertex, ""],
    ] as const) {
      const { settings } = await settingsOf(t, env);
      assert.equal(settings.env.HOME, "/dev/null");
      assert.equal(settings.env.NIBFIN_GUARD_HOME, kept);
    }
  });

  it("leaves the home with a key file, or without Vertex", async () => {
    const t = await setup();
    const keyed = {
      CLAUDE_CODE_USE_VERTEX: "1", GOOGLE_APPLICATION_CREDENTIALS: "/key.json",
    };
    for (const env of [keyed, {}]) {
      assert.equal((await settingsOf(t, env)).settings.env.HOME, undefined);
    }
  });
});

describe("an older login", () => {
  it("has its .config.json read in place of .claude.json", async () => {
    const home = await folder();
    await write(join(home, ".claude.json"), "{\"a\": 1}");
    await write(join(home, ".config.json"),
      "{\"b\": 2, \"hasTrustDialogAccepted\": true}");
    assert.equal(await untrustedClaudeJson(home), "{\"b\":2}");
  });
});

describe("linkedRootSkills", () => {
  it("lists the skills that need a link to load", async () => {
    const workspace = await folder();
    const skills = join(workspace, ".claude", "skills");
    await write(join(skills, "plain", "SKILL.md"), "plain");
    await write(join(skills, "note.md"), "no skill");
    await link(join(skills, "folder"), "plain");
    await link(join(skills, "file", "SKILL.md"), "../plain/SKILL.md");
    await link(join(skills, "broken"), "nowhere");
    assert.deepEqual(await linkedRootSkills(workspace), ["broken", "file", "folder"]);
  });

  for (const linked of [".claude", ".claude/skills"]) {
    it(`lists every skill behind a linked ${linked}`, async () => {
      const workspace = await folder();
      await write(join(workspace, "real", "skills", "plain", "SKILL.md"), "plain");
      const target = join(workspace, "real", linked === ".claude" ? "" : "skills");
      await link(join(workspace, linked), target);
      assert.deepEqual(await linkedRootSkills(workspace), ["plain"]);
    });
  }

  it("lists none without the folder", async () => {
    assert.deepEqual(await linkedRootSkills(await folder()), []);
  });
});

describe("untrustedClaudeJson", () => {
  it("removes every trust mark and keeps the rest", async () => {
    const home = await folder();
    await write(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { id: "a" },
      hasTrustDialogAccepted: true,
      projects: {
        "/workspace": { hasTrustDialogAccepted: true, allowedTools: [] },
        "/odd": null,
      },
    }));
    assert.deepEqual(JSON.parse(await untrustedClaudeJson(home)), {
      oauthAccount: { id: "a" },
      projects: { "/workspace": { allowedTools: [] }, "/odd": null },
    });
  });

  for (const [what, make] of [
    ["is not JSON", (file: string) => write(file, "{secret")],
    ["cannot be read", (file: string) => mkdir(file)],
  ] as const) {
    it(`names a file that ${what}, never its content`, async () => {
      const home = await folder();
      const file = join(home, ".claude.json");
      await make(file);
      await assert.rejects(untrustedClaudeJson(home), {
        code: "AGENT_CONFIG_INVALID",
        message: `${file} cannot be read as a JSON object`,
        cause: undefined,
      });
    });
  }
});

describe("ownNode", () => {
  it("is the image's node when Core runs on the copied loader", () => {
    assert.equal(ownNode("/usr/lib/nibfin-guard/system/ld.so"), "/usr/local/bin/node");
    assert.equal(ownNode("/opt/node"), "/opt/node");
    assert.equal(ownNode(), process.execPath);
  });
});

describe("the guard's files", () => {
  const read = (name: string) => readFile(join(image, name), "utf8");

  it("removes from commands every value the managed file empties", async () => {
    const managed = JSON.parse(await read("managed-settings.json")) as Settings;
    const lib = await read("lib.sh");
    // The shell's own option lists are read-only: they are no longer exported instead.
    const kept = /export -n (SHELLOPTS BASHOPTS)$/m.exec(lib)![1];
    const list = /for guard_name in (PS4 [^;]*); do/.exec(lib)![1];
    const empty = Object.entries(managed.env)
      .filter(([, value]) => value === "")
      .map(([name]) => name);
    assert.deepEqual([...kept.split(" "), ...list.split(/[\s\\]+/)], empty);
  });

  it("keeps a signal from opening an inspector where the login is in reach", async () => {
    const main = new URL("../cli/main.ts", import.meta.url);
    for (const text of [
      await read("start"), await read("bin/node"), await readFile(main, "utf8"),
    ]) {
      assert.match(text, /node .*(\\\n\s+)?.*--disable-sigusr1/);
    }
  });

  it("names its programs as the managed file does", async () => {
    const managed = JSON.parse(await read("managed-settings.json")) as Settings;
    assert.equal(managed.env.CLAUDE_CODE_SHELL_PREFIX, "/usr/lib/nibfin-guard/exec");
    // Claude Code takes a shell only when its path names bash or zsh.
    for (const name of ["SHELL", "CLAUDE_CODE_SHELL"]) {
      assert.equal(managed.env[name], "/usr/lib/nibfin-guard/shell/bash");
    }
    assert.equal(managed.allowManagedHooksOnly, true);
    assert.equal(managed.disableClaudeAiConnectors, true);
  });
});
