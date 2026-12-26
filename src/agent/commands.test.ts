import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  createCoveredRunner,
  plainRunner,
  removedAfter,
  removeTree,
  type CommandRunner,
} from "./commands.ts";
import { makeTempDir } from "./fake-cli.test.ts";

/**
 * A stand-in for the copied loader: records the request, reports the start as
 * `core-command` does and runs the program. `FAKE_FAIL` fails like a broken `bwrap`.
 */
const fakeLoader = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_LOG"
shift 6
if [ -n "\${FAKE_FAIL-}" ]; then
  echo "bwrap: no permissions" >&2
  exit 1
fi
echo started >&3
exec 3>&-
exec "$@"
`;

let root: string;
let paths: { dir: string; var: string };
let log: string;
before(async () => {
  root = await makeTempDir("commands-");
  paths = { dir: join(root, "guard"), var: join(root, "var") };
  await mkdir(join(paths.dir, "system"), { recursive: true });
  const loader = join(paths.dir, "system", "ld.so");
  await writeFile(loader, fakeLoader);
  await chmod(loader, 0o755);
  log = join(root, "request");
});
after(() => rm(root, { recursive: true, force: true }));

function request(script: string, extra: Record<string, string> = {}) {
  return {
    command: { command: "/bin/sh", args: ["-c"] },
    args: [script],
    cwd: root,
    env: { PATH: process.env.PATH, FAKE_LOG: log, ...extra },
  };
}

/** A streaming request and what it wrote. */
function streaming(script: string, extra: Record<string, string> = {}) {
  const output = { stdout: "", stderr: "", lines: [] as string[] };
  return {
    output,
    request: {
      ...request(script, extra),
      stdin: "from stdin\n",
      stdout: { write: (chunk: Uint8Array | string) => (output.stdout += String(chunk)) },
      stderr: { write: (chunk: Uint8Array | string) => (output.stderr += String(chunk)) },
      onLine: (line: string) => output.lines.push(line),
    },
  };
}

describe("createCoveredRunner", () => {
  const covered = () => createCoveredRunner(paths);

  it("starts the program through core-command, keeping cwd and env", async () => {
    const script = 'printf "%s|%s" "$PWD" "$EXTRA"';
    const result = await covered().captured(request(script, { EXTRA: "kept" }));
    assert.equal(result.stdout, `${root}|kept`);
    const system = join(paths.dir, "system");
    assert.deepEqual((await readFile(log, "utf8")).split("\n"), [
      "--inhibit-cache",
      "--library-path",
      `${system}/lib/x86_64-linux-gnu:${system}/lib/aarch64-linux-gnu`,
      `${system}/bin/bash`,
      "-p",
      join(paths.dir, "core-command"),
      "/bin/sh",
      "-c",
      script,
      "",
    ]);
  });

  it("takes git from where the image has it, not from the PATH", async () => {
    const git = { ...request(""), command: { command: "git", args: [] } };
    await covered().captured({ ...git, args: ["--version"] });
    assert.match(await readFile(log, "utf8"), /core-command\n\/usr\/bin\/git\n/);
  });

  it("returns the program's own exit code and error output", async () => {
    const result = await covered().captured(request("echo no >&2; exit 7"));
    assert.equal(result.status.exitCode, 7);
    assert.equal(result.stderr, "no\n");
  });

  it("streams the input and output", async () => {
    const run = streaming("cat; echo warning >&2; exit 3");
    const status = await covered().streamed(run.request);
    assert.equal(status.exitCode, 3);
    assert.deepEqual(run.output, {
      stdout: "from stdin\n",
      stderr: "warning\n",
      lines: ["from stdin"],
    });
  });

  it("stops when the program was not started, whatever the exit code", async () => {
    const failing = { FAKE_FAIL: "1" };
    const expected = {
      code: "AGENT_LOGIN_PROTECTION_FAILED",
      message: "The protection of the Claude login could not start, so /bin/sh was " +
        "not started. bwrap: no permissions\n",
    };
    await assert.rejects(covered().captured(request("true", failing)), expected);
    const run = streaming("true", failing);
    await assert.rejects(covered().streamed(run.request), expected);
    assert.equal(run.output.stderr, "bwrap: no permissions\n");
  });

  it("stops when the guard itself is missing", async () => {
    const missing = createCoveredRunner({ dir: join(root, "none"), var: paths.var });
    await assert.rejects(missing.captured(request("true")), {
      code: "AGENT_LOGIN_PROTECTION_FAILED",
      message: /so \/bin\/sh was not started\. .*ENOENT/,
    });
  });
});

describe("removeTree and removedAfter", () => {
  async function folder(name: string): Promise<string> {
    const path = join(root, name);
    await mkdir(join(path, "sub"), { recursive: true });
    return path;
  }
  const gone = (path: string) => assert.rejects(stat(path), { code: "ENOENT" });
  const failing: CommandRunner = {
    ...plainRunner,
    captured: () => Promise.resolve({
      status: { exitCode: 1, signal: null },
      stdout: "",
      stderr: "rm: busy\n",
    }),
  };

  it("removes a folder and reports a failed removal", async () => {
    const path = await folder("tree");
    await removeTree(plainRunner.captured, path);
    await gone(path);
    await assert.rejects(removeTree(failing.captured, path), {
      message: `Could not remove ${path} (exit code 1): rm: busy`,
    });
  });

  it("removes the folder after the work, also after a failed one", async () => {
    const done = await folder("done");
    assert.equal(await removedAfter(plainRunner, done, () => Promise.resolve(2)), 2);
    await gone(done);
    const failed = await folder("failed");
    const work = () => Promise.reject(new Error("work failed"));
    await assert.rejects(removedAfter(plainRunner, failed, work), /^Error: work failed/);
    await gone(failed);
  });

  it("never replaces the work's error with a failed removal", async () => {
    const work = () => Promise.reject(new Error("work failed"));
    await assert.rejects(removedAfter(failing, root, work), /^Error: work failed/);
    const done = () => Promise.resolve();
    await assert.rejects(removedAfter(failing, root, done), /Could not remove/);
  });
});
