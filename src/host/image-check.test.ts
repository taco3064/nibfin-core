import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { capture } from "../cli/fake-io.test.ts";
import { runImageCheck } from "../cli/image-check.ts";
import { defaultRunDeps, usage } from "../cli/run.ts";
import { checkImage } from "./image-check.ts";
import {
  checkArgs,
  images,
  link,
  modules,
  native,
  path,
  write,
} from "./image-fixtures.test.ts";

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
    ["the Claude CLI native binary", (r) => write(r, native, "x"),
      /native\/claude: the contents differ/],
    ["rulesync", (r) => write(r, `${modules}/rulesync/dist/cli/index.js`, "x"),
      /rulesync\/dist\/cli\/index\.js: the contents differ/],
    ["node", (r) => write(r, "/usr/local/bin/node", "x"),
      /bin\/node: the contents differ/],
    ["the entrypoint", (r) => write(r, "/usr/local/bin/docker-entrypoint.sh", "x"),
      /docker-entrypoint\.sh: the contents differ/],
    ["the init program", (r) => write(r, "/usr/bin/tini-static", "x"),
      /^\/usr\/bin\/tini-static: the contents differ/],
    ["a removed init program", (r) => rm(join(r, "/usr/bin/tini-static")),
      /^\/usr\/bin\/tini-static: official file.*project absent/],
    ["its interpreter", (r) => write(r, "/usr/bin/dash", "x"),
      /\/usr\/bin\/dash: the contents differ/],
    ["the interpreter link", replace("/usr/bin/sh", "env"), /\/usr\/bin\/sh: official/],
    ["env", (r) => write(r, "/usr/bin/env", "x"), /\/usr\/bin\/env: the contents differ/],
    ["the nibfin link", replace("/usr/local/bin/nibfin", "/usr/bin/env"),
      /nibfin: PATH leads to \/usr\/bin\/env, not the official/],
    ["a removed command", (r) => rm(join(r, "/usr/local/bin/claude")),
      /claude: PATH leads to nothing/],
    ["a writable official file", (r) => chmod(join(r, native), 0o777),
      /native\/claude: official file, mode 755/],
    ["a writable directory of a tree",
      (r) => chmod(join(r, `${modules}/@anthropic-ai/claude-code/bin`), 0o777),
      /claude-code\/bin: /],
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
    ["a guard script", (r) => write(r, "/usr/lib/nibfin-guard/exec", "x"),
      /^\/usr\/lib\/nibfin-guard: official absent/],
    ["a managed settings file", (r) => write(r, "/etc/claude-code/more.json", "{}"),
      /^\/etc\/claude-code: official absent/],
    ["bubblewrap", (r) => write(r, "/usr/bin/bwrap", "x"), /^\/usr\/bin\/bwrap: /],
    ["a preload file", (r) => write(r, "/etc/ld.so.preload", "/tmp/x.so"),
      /^\/etc\/ld\.so\.preload: official absent/],
    ["the name service modules", (r) => write(r, "/etc/nsswitch.conf", "x"),
      /^\/etc\/nsswitch\.conf: official absent/],
  ] as Array<[string, (root: string) => Promise<unknown>, RegExp]>) {
    it(`fails on ${what}`, async () => {
      const differences = await check(change);
      assert.ok(differences.some((line) => found.test(line)), differences.join("\n"));
    });
  }

  it("passes a changed system library and an added link", async () => {
    assert.deepEqual(await check(async (root) => {
      await write(root, "/usr/lib/x86_64-linux-gnu/libm.so.6", "changed");
      await link(root, "/opt/toolchain/login", "/nibfin/home/.credentials.json");
    }), []);
  });

  const hosts = (mode: number, text = "") =>
    (root: string) => write(root, "/etc/hosts", text, mode);

  for (const mode of [0o700, 0o755]) {
    it(`passes an empty mount target of mode ${mode.toString(8)}`, async () => {
      assert.deepEqual(await check(hosts(mode)), []);
    });
  }

  for (const [what, change] of [
    ["with content", hosts(0o644, "127.0.0.1 localhost\n")],
    ["that is a link", (r) => link(r, "/etc/hosts", "/usr/bin/env")],
    ["that is a directory", (r) => mkdir(join(r, "/etc/hosts"))],
    ["writable by its group", hosts(0o720)],
    ["writable by others", hosts(0o702)],
    ["with the setuid bit", hosts(0o4700)],
    ["with the setgid bit", hosts(0o2700)],
    ["with the sticky bit", hosts(0o1700)],
  ] as Array<[string, (root: string) => Promise<unknown>]>) {
    it(`fails on a mount target ${what}`, async () => {
      const differences = await check(change);
      assert.match(differences.join("\n"), /^\/etc\/hosts: official absent; project /);
    });
  }

  it("fails on an empty file at another path that must be absent", async () => {
    const differences = await check((r) => write(r, "/nibfin", "", 0o700));
    assert.match(differences.join("\n"), /^\/nibfin: official absent; project file/);
  });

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

  it("exits 0 for the same image and prints the first differences", async () => {
    assert.deepEqual(await run(checkArgs(await images())), { code: 0, text: "" });
    const changed = await images(async (root) => {
      for (let n = 0; n < 25; n += 1) {
        await write(root, `/opt/nibfin/extra${n}`);
      }
    });
    const { code, text } = await run(checkArgs(changed));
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
