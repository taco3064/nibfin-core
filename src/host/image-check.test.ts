import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { capture } from "../cli/fake-io.test.ts";
import { runImageCheck } from "../cli/image-check.ts";
import { defaultRunDeps, usage } from "../cli/run.ts";
import { checkImage } from "./image-check.ts";

const path = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/bin"];
const modules = "/usr/local/lib/node_modules";
const native = `${modules}/@openai/codex/node_modules/native/codex`;

async function write(root: string, file: string, text = file, mode = 0o755) {
  const full = join(root, file);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, text);
  await chmod(full, mode);
}

async function link(root: string, file: string, target: string) {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await symlink(target, join(root, file));
}

/** A small copy of the official image's layout. */
async function official(root: string) {
  const env = "#!/usr/bin/env node\n";
  await write(root, "/usr/local/bin/node", "node");
  await write(root, "/usr/local/bin/docker-entrypoint.sh", "#!/bin/sh\nexec \"$@\"\n");
  await write(root, "/opt/nibfin/dist/cli/main.js", env);
  await link(root, "/usr/local/bin/nibfin", "/opt/nibfin/dist/cli/main.js");
  await write(root, `${modules}/@anthropic-ai/claude-code/bin/claude.exe`, "claude");
  await link(root, "/usr/local/bin/claude",
    "../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe");
  await write(root, `${modules}/@openai/codex/bin/codex.js`, env);
  await write(root, native, "native");
  await link(root, "/usr/local/bin/codex",
    "../lib/node_modules/@openai/codex/bin/codex.js");
  await write(root, `${modules}/rulesync/dist/cli/index.js`, env);
  await link(root, "/usr/local/bin/rulesync",
    "../lib/node_modules/rulesync/dist/cli/index.js");
  await write(root, "/usr/bin/env", "env");
  await write(root, "/usr/bin/dash", "dash");
  await link(root, "/usr/bin/sh", "dash");
  await link(root, "/bin", "usr/bin");
  for (const dir of ["/usr/local/sbin", "/workspace", "/etc", "/proc"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
}

async function images(change: (root: string) => Promise<unknown> = async () => {}) {
  const dir = await makeTempDir("image-check-");
  const officialRoot = join(dir, "official");
  const projectRoot = join(dir, "project");
  await official(officialRoot);
  await cp(officialRoot, projectRoot,
    { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  await change(projectRoot);
  return { officialRoot, projectRoot };
}

async function check(
  change?: (root: string) => Promise<unknown>,
  appended: string[] = [],
) {
  return checkImage({
    ...await images(change),
    officialPath: path,
    projectPath: [...path, ...appended],
    workdir: "/workspace",
  });
}

const replace = (file: string, target: string) => async (root: string) => {
  await rm(join(root, file), { recursive: true });
  await link(root, file, target);
};

describe("checkImage", () => {
  it("passes an identical image and what a project may add", async () => {
    assert.deepEqual(await check(), []);
    assert.deepEqual(await check(async (root) => {
      await write(root, "/usr/local/bin/gcc");
      await write(root, "/workspace/claude");
      await write(root, "/opt/cargo/bin/claude");
      await chmod(join(root, "/opt/cargo/bin"), 0o777);
    }, ["/opt/cargo/bin"]), []);
  });

  for (const [what, change, found] of [
    ["Core", (r) => write(r, "/opt/nibfin/dist/cli/main.js", "#!/usr/bin/env node\n//"),
      /^\/opt\/nibfin\/dist\/cli\/main\.js: the contents differ/],
    ["a file added to Core", (r) => write(r, "/opt/nibfin/extra"),
      /^\/opt\/nibfin\/extra: official absent/],
    ["the Claude CLI",
      (r) => write(r, `${modules}/@anthropic-ai/claude-code/bin/claude.exe`, "x"),
      /claude\.exe: the contents differ/],
    ["the Codex native binary", (r) => write(r, native, "x"),
      /native\/codex: the contents differ/],
    ["rulesync", (r) => write(r, `${modules}/rulesync/dist/cli/index.js`, "x"),
      /rulesync\/dist\/cli\/index\.js: the contents differ/],
    ["node", (r) => write(r, "/usr/local/bin/node", "x"),
      /bin\/node: the contents differ/],
    ["the entrypoint", (r) => write(r, "/usr/local/bin/docker-entrypoint.sh", "x"),
      /docker-entrypoint\.sh: the contents differ/],
    ["its interpreter", (r) => write(r, "/usr/bin/dash", "x"),
      /\/usr\/bin\/dash: the contents differ/],
    ["the interpreter link", replace("/usr/bin/sh", "env"), /\/usr\/bin\/sh: official/],
    ["env", (r) => write(r, "/usr/bin/env", "x"), /\/usr\/bin\/env: the contents differ/],
    ["the nibfin link", replace("/usr/local/bin/nibfin", "/usr/bin/env"),
      /nibfin: PATH leads to \/usr\/bin\/env, not the official/],
    ["a removed command", (r) => rm(join(r, "/usr/local/bin/claude")),
      /claude: PATH leads to nothing/],
    ["a writable official file", (r) => chmod(join(r, native), 0o777),
      /native\/codex: official file, mode 755/],
    ["a writable directory of a tree",
      (r) => chmod(join(r, `${modules}/@openai/codex/bin`), 0o777), /codex\/bin: /],
    ["a writable PATH directory", (r) => chmod(join(r, "/usr/local/sbin"), 0o777),
      /^\/usr\/local\/sbin: official directory, mode 755.*project directory, mode 777/],
    ["a writable ancestor", (r) => chmod(join(r, "/usr/local"), 0o775),
      /^\/usr\/local: /],
    ["a PATH directory the official image lacks", (r) => mkdir(join(r, "/usr/sbin")),
      /^\/usr\/sbin: official absent/],
    ["a PATH directory made a link", replace("/usr/local/sbin", "/workspace"),
      /^\/usr\/local\/sbin: official directory/],
    ["a workspace made a link", replace("/workspace", "/usr/local/sbin"),
      /^\/workspace: official directory.*project link to \/usr\/local\/sbin/],
    ["a changed workspace mode", (r) => chmod(join(r, "/workspace"), 0o700),
      /^\/workspace: /],
    ["a workspace made a pipe", async (r) => {
      await rm(join(r, "/workspace"), { recursive: true });
      execFileSync("mkfifo", [join(r, "/workspace")]);
    }, /^\/workspace: official directory.*project other/],
    ["a created mount parent", (r) => mkdir(join(r, "/nibfin")), /^\/nibfin: /],
    ["a created mount link", (r) => link(r, "/nibfin", "/usr/local/bin"), /^\/nibfin: /],
    ["a runtime mount made a link", replace("/proc", "/usr"), /^\/proc: /],
    ["a resolv.conf link", (r) => link(r, "/etc/resolv.conf", "/usr/bin/env"),
      /^\/etc\/resolv\.conf: official absent/],
  ] as Array<[string, (root: string) => Promise<unknown>, RegExp]>) {
    it(`fails on ${what}`, async () => {
      const differences = await check(change);
      assert.ok(differences.some((line) => found.test(line)), differences.join("\n"));
    });
  }

  it("fails on a guarded name earlier on PATH", async () => {
    for (const name of ["claude", "node", "nibfin", "docker-entrypoint.sh"]) {
      const differences = await check((r) => write(r, `/usr/local/sbin/${name}`));
      assert.match(differences[0], new RegExp(`^${name}: PATH leads to /usr/local/sbin`));
    }
  });

  it("keeps symlinks of the project image inside its root", async () => {
    const differences = await check(
      replace("/usr/local/bin/claude", "../../../../../../usr/bin/env"));
    assert.match(differences.join("\n"), /claude: PATH leads to \/usr\/bin\/env,/);
    await assert.rejects(
      check(replace("/usr/local/bin/claude", "claude")), /too many symlinks/);
  });

  it("fails on an unreadable entry and takes a directory as no script", async () => {
    const roots = await images();
    const input = { ...roots, officialPath: path, projectPath: path,
      workdir: "/workspace" };
    // A directory in place of a command resolves, but has no interpreter.
    for (const root of [roots.officialRoot, roots.projectRoot]) {
      await mkdir(join(root, "/usr/local/sbin/claude"));
    }
    assert.deepEqual(await checkImage(input), []);
    const sbin = join(roots.projectRoot, "/usr/local/sbin");
    await chmod(sbin, 0o000);
    try {
      await assert.rejects(checkImage(input), { code: "EACCES" });
    } finally {
      await chmod(sbin, 0o755);
    }
  });

  it("guards no further command for an env line without a name", async () => {
    const roots = await images();
    for (const root of [roots.officialRoot, roots.projectRoot]) {
      await write(root, `${modules}/rulesync/dist/cli/index.js`, "#!/usr/bin/env\n");
    }
    const input = { ...roots, officialPath: path, projectPath: path };
    assert.deepEqual(await checkImage({ ...input, workdir: "/workspace" }), []);
  });

  it("reports a command the official image does not have", async () => {
    const differences = await checkImage({
      ...await images(),
      officialPath: ["/usr/local/sbin"],
      projectPath: ["/usr/local/sbin"],
      workdir: "/workspace",
    });
    assert.match(differences[0], /^nibfin: the official image has no such command/);
  });
});

describe("nibfin image-check", () => {
  async function run(args: string[]) {
    const out: string[] = [];
    const sink = { write: (text: string) => void out.push(text) };
    const code = await runImageCheck(args, { stdout: sink, stderr: sink });
    return { code, text: out.join("") };
  }
  const args = (roots: Awaited<ReturnType<typeof images>>) => [
    "--official", roots.officialRoot, "--root", roots.projectRoot,
    "--official-path", path.join(":"), "--project-path", path.join(":"),
    "--workdir", "/workspace",
  ];

  it("exits 0 for the same image and prints the first differences", async () => {
    assert.deepEqual(await run(args(await images())), { code: 0, text: "" });
    const changed = await images(async (root) => {
      for (let n = 0; n < 25; n += 1) {
        await write(root, `/opt/nibfin/extra${n}`);
      }
    });
    const { code, text } = await run(args(changed));
    assert.equal(code, 1);
    assert.equal(text.trim().split("\n").length, 21);
    assert.match(text, /and 5 more differences\n$/);
  });

  it("is a nibfin subcommand that --help does not list", async () => {
    const called = await capture(["image-check"], defaultRunDeps);
    assert.match(called.stderr, /image-check needs/);
    assert.doesNotMatch(usage, /image-check/);
  });

  it("needs every option", async () => {
    const { code, text } = await run(["--root", "/x"]);
    assert.equal(code, 1);
    assert.match(text, /image-check needs --official/);
  });
});
