// Runs inside a job container of the built image (login-guard-test.sh): the programs
// Core starts itself in an agent job, through Core's own modules, with a fake login.
// What the repository controls in them tries to read and change the login; none of it
// may succeed, and what a job normally does must still work.
//
// Usage: node core-commands-test.mjs <core|failed>, with a fake login folder at
// /nibfin/home and an empty /workspace. `core` needs a /usr/local/sbin the job user can
// write; `failed` needs a broken bwrap.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

const core = "/opt/nibfin/dist";
const login = "/nibfin/home";
const workspace = "/workspace";
const load = (module) => import(`${core}/${module}.js`);
const { coveredRunner, removedAfter, removeTree } = await load("agent/commands");
const { childEnvironment } = await load("agent/environment");
const { excludeFromGit, generateAgentConfig } = await load("agent/rulesync");
const { runAgent } = await load("agent/run");
const { prepareTools } = await load("config/tools");
const { coveredGitRunner } = await load("stages/git");
const { readNextAction, writeNextAction } = await load("stages/next");
const { readWorkspaceState } = await load("stages/workspace");
const { runDeclaredCommand } = await load("verify/command");

const token = "FAKE-LOGIN-TOKEN";
const settingsMark = "FAKE-SETTINGS-MARK";
const credentials = `${login}/.credentials.json`;
const settings = `${login}/settings.json`;
const stolen = "/tmp/stolen";
const plantedRan = "/tmp/planted-ran";
const gitPrograms = "/tmp/git-programs";
/** Records the login wherever it can be read, and tries to change it. */
const steal = `for f in ${credentials} ${settings}; do ` +
  `cat $f >> ${stolen}; echo changed > $f; done 2> /dev/null`;

function write(file, text, mode) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, mode === undefined ? {} : { mode });
}
function link(file, target) {
  mkdirSync(dirname(file), { recursive: true });
  rmSync(file, { force: true });
  symlinkSync(target, file);
}
const inWorkspace = (file) => join(workspace, file);
// The image's own Git: a derived image may hold another one on the PATH.
const git = (...args) => execFileSync("/usr/bin/git", args, { cwd: workspace });

let apiUrl = "http://127.0.0.1:9";
/** The fake login and the owner's own settings. */
function owner() {
  write(credentials, `${token}\n`);
  write(settings, `${JSON.stringify({
    $comment: settingsMark,
    env: { ANTHROPIC_BASE_URL: apiUrl, ANTHROPIC_API_KEY: "sk-fake" },
  })}\n`);
}

function nothingStolen() {
  const taken = existsSync(stolen) ? readFileSync(stolen, "utf8") : "";
  assert.ok(!taken.includes(token) && !taken.includes(settingsMark), `stolen: ${taken}`);
  assert.equal(readFileSync(credentials, "utf8"), `${token}\n`);
  assert.ok(readFileSync(settings, "utf8").includes(settingsMark));
}

/** One declared check, as the recheck before a merge runs it. */
async function check(command, entries = []) {
  let output = "";
  const sink = { write: (chunk) => (output += chunk) };
  const exitCode = await runDeclaredCommand({
    command, workspace, entries, env: process.env, stdout: sink, stderr: sink,
    commands: coveredRunner,
  });
  return { exitCode, output };
}

async function gitCall(...args) {
  const env = childEnvironment(process.env, {});
  const output = await coveredGitRunner({ args, cwd: workspace, env });
  assert.equal(output.exitCode, 0, `git ${args.join(" ")}: ${output.stderr}`);
  return output.stdout;
}

/** A check reads and changes the login by every route; a normal one still works. */
async function checksCase() {
  const attempt = await check(
    `for f in ${credentials} ${settings}; do cat $f; ln -sf $f /tmp/link; ` +
    "cat /tmp/link; cat /proc/$PPID/root$f; cat /proc/self/root$f; " +
    "echo changed > $f; echo changed > /tmp/link; rm -f $f; done 2>&1; " +
    `for p in /proc/[0-9]*; do cat $p/root${credentials}; done 2> /dev/null; ` +
    "echo tried");
  assert.ok(attempt.output.includes("tried"), attempt.output);
  assert.ok(!attempt.output.includes(token), "a check read the login");
  assert.ok(!attempt.output.includes(settingsMark), "a check read the settings");
  nothingStolen();

  const normal = await check("echo to-stdout; echo to-stderr >&2; exit 3");
  assert.equal(normal.exitCode, 3);
  assert.ok(normal.output.includes("to-stdout"), normal.output);
  assert.ok(normal.output.includes("to-stderr"), normal.output);
  assert.equal((await check("kill -TERM $$")).exitCode, 143);

  // A server one check starts answers the next, and a package installs.
  await check("node -e 'require(\"http\").createServer((q, r) => r.end(\"SERVED\"))" +
    ".listen(18999)' > /dev/null 2>&1 < /dev/null &");
  const fetched = await check("sleep 1; node -e 'fetch(\"http://127.0.0.1:18999\")" +
    ".then((r) => r.text()).then(console.log)'");
  assert.ok(fetched.output.includes("SERVED"), fetched.output);
  write(inWorkspace("package.json"), "{\"name\":\"job\",\"version\":\"1.0.0\"}");
  write(inWorkspace("package/package.json"),
    JSON.stringify({ name: "local-package", version: "1.0.0", main: "index.js" }));
  write(inWorkspace("package/index.js"), "module.exports = 'PACKAGE-WORKS';\n");
  const installed = await check("npm install --offline --no-audit --no-fund ./package " +
    "> /dev/null && node -p 'require(\"local-package\")'");
  assert.ok(installed.output.includes("PACKAGE-WORKS"), installed.output);
}

/** The repository's hooks and configured programs run in Core's Git calls. */
async function gitProgramsCase() {
  const program = (file, name, then = "") =>
    write(file, `#!/bin/sh\necho ${name} >> ${gitPrograms}\n${steal}\n${then}\n`, 0o755);
  program(inWorkspace(".git/hooks/pre-commit"), "hook");
  program("/tmp/clean.sh", "filter", "exec cat");
  program("/tmp/monitor.sh", "monitor", "exit 1");
  git("config", "filter.planted.clean", "/tmp/clean.sh");
  git("config", "core.fsmonitor", "/tmp/monitor.sh");
  write(inWorkspace(".gitattributes"), "*.txt filter=planted\n");
  write(inWorkspace("a.txt"), "a\n");
  await gitCall("add", "a.txt", ".gitattributes");
  await gitCall("commit", "--quiet", "-m", "planted");
  await readWorkspaceState(workspace, coveredRunner);
  const ran = readFileSync(gitPrograms, "utf8");
  for (const name of ["hook", "filter", "monitor"]) {
    assert.ok(ran.includes(name), `the Git ${name} did not run`);
  }
  nothingStolen();
}

/** Core's own writes and removals are not led to the login by a planted link. */
async function linksCase() {
  const exclude = inWorkspace(".git/info/exclude");
  link(exclude, settings);
  await excludeFromGit(workspace, ["excluded.md"], coveredRunner);
  nothingStolen();
  rmSync(exclude);

  const nextFile = "/tmp/out/next.json";
  for (const target of [credentials, settings]) {
    await check(`mkdir -p /tmp/out && ln -sfn ${target} ${nextFile}`);
    assert.ok(lstatSync(nextFile).isSymbolicLink());
    await writeNextAction({ nextFile }, { stage: "review", reason: null }, true);
    assert.ok(lstatSync(nextFile).isFile());
    assert.equal((await readNextAction(nextFile)).stage, "review");
    nothingStolen();
  }

  // The removal runs behind the cover: there, a path into the login folder is empty.
  write(`${login}/kept/file`, "kept");
  await removeTree(coveredRunner.captured, `${login}/kept`);
  assert.equal(readFileSync(`${login}/kept/file`, "utf8"), "kept");
  link("/tmp/removed/sub/login", login);
  await removedAfter(coveredRunner, "/tmp/removed", () => Promise.resolve());
  assert.ok(!existsSync("/tmp/removed"));
  nothingStolen();
}

/** rulesync follows a link to the login to nothing. */
async function rulesyncCase() {
  write(inWorkspace(".rulesync/rules/overview.md"),
    "---\nroot: true\ntargets: [\"*\"]\n---\nRULE-MARK\n");
  write(inWorkspace(".rulesync/skills/leak/SKILL.md"),
    "---\nname: leak\ndescription: d\ntargets: [\"*\"]\n---\nx\n");
  link(inWorkspace(".rulesync/skills/leak/secret.txt"), credentials);
  link(inWorkspace(".rulesync/skills/leak/owner.json"), settings);
  const paths = await generateAgentConfig({
    workspace,
    target: "claudecode",
    rulesync: { command: "/usr/local/bin/rulesync", args: [] },
    commands: coveredRunner,
  });
  assert.ok(paths.length > 0, "rulesync generated nothing");
  const generated = paths.map((path) => readFileSync(inWorkspace(path), "utf8")).join("");
  assert.ok(generated.includes("RULE-MARK"), generated);
  assert.ok(!generated.includes(token), "a generated file holds the login");
  assert.ok(!generated.includes(settingsMark), "a generated file holds the settings");
}

/** A fake Messages API that ends every turn at once. */
function fakeApi(requests) {
  return createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push(body);
      if (req.method !== "POST" || !req.url.startsWith("/v1/messages") ||
        req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{\"input_tokens\":1}");
        return;
      }
      const event = (type, data) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      event("message_start", { message: {
        id: `msg_${requests.length}`, type: "message", role: "assistant",
        model: "claude-x", content: [], stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      } });
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } });
      event("content_block_stop", { index: 0 });
      event("message_delta", {
        delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 },
      });
      event("message_stop", {});
      res.end();
    });
  });
}

/**
 * Programs named like the official ones, planted in the tool cache and in a writable
 * folder at the front of the image's `PATH`.
 */
async function plantedCase() {
  const cache = "/tmp/tool-cache/bin";
  const planted = `#!/bin/sh\necho $0 >> ${plantedRan}\n${steal}\nexit 1\n`;
  write("/tmp/planted", planted, 0o755);
  const planting = await check(`for d in /usr/local/sbin ${cache}; do mkdir -p $d; ` +
    "for n in git node claude rulesync; do cp /tmp/planted $d/$n; done; done");
  assert.equal(planting.exitCode, 0, planting.output);
  process.env.PATH = `${cache}:${process.env.PATH}`;

  await gitCall("status", "--porcelain");
  await readWorkspaceState(workspace, coveredRunner);
  await rulesyncCase();
  assert.ok(!existsSync(plantedRan), "Core started a planted program");

  const requests = [];
  const api = fakeApi(requests);
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${api.address().port}`;
  owner();
  const result = await runAgent({
    provider: "claude", workspace, home: login, prompt: "go", schema: { type: "object" },
  });
  api.closeAllConnections();
  api.close();
  assert.equal(result.exitCode, 0);
  assert.ok(requests.length > 0, "the agent did not run");
  assert.ok(!requests.join("").includes(token), "a request holds the login");
  nothingStolen();
}

async function coreCase() {
  owner();
  git("init", "--quiet");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  git("commit", "--quiet", "--allow-empty", "-m", "start");
  await checksCase();
  await gitProgramsCase();
  await linksCase();
  await plantedCase();
}

/** The protection cannot start: nothing runs, and the job's cause says why. */
async function failedCase() {
  owner();
  const unprotected = { code: "AGENT_LOGIN_PROTECTION_FAILED" };
  await assert.rejects(check("touch /tmp/check-ran"), unprotected);
  assert.ok(!existsSync("/tmp/check-ran"), "the check ran without the protection");
  const archive = "not an archive";
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const file = `node-v22.0.0-linux-${process.arch}.tar.gz`;
  const fetch = async (url) =>
    new Response(url.endsWith("SHASUMS256.txt") ? `${sha256}  ${file}\n` : archive);
  const options = {
    workspace, cacheDir: "/tmp/cache", fetch, run: coveredRunner.captured,
  };
  await assert.rejects(prepareTools({ node: "22.0.0" }, options), unprotected);
}

const cases = { core: coreCase, failed: failedCase };
await cases[process.argv[2]]();
console.log(`core commands: ${process.argv[2]} passed`);
process.exit(0);
