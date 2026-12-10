import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir, makeWorkspace } from "../agent/fake-cli.test.ts";
import { type GitRunner, runGitProcess } from "../stages/git.ts";
import { readContainerfile, validateContainerfile } from "./containerfile.ts";
import { JobLog } from "./job-log.ts";

/** The problems `validateContainerfile` lists, or none. */
function problems(text: string): string[] {
  try {
    validateContainerfile(text);
    return [];
  } catch (error) {
    const { code, message } = error as Error & { code: string };
    assert.equal(code, "CONFIG_INVALID");
    const [head, ...lines] = message.split("\n");
    assert.equal(head, ".nibfin/Containerfile is invalid:");
    return lines;
  }
}

const after = (line: string) => problems(`FROM nibfin\n${line}\n`);

describe("validateContainerfile", () => {
  it("takes every allowed instruction and form", () => {
    assert.deepEqual(problems([
      "\ufeff# A comment, then a blank line.",
      "",
      "from nibfin",
      "user root",
      "ARG VERSION=21",
      "RUN apt-get update \\",
      "  # a comment inside the continuation",
      "",
      "  && apt-get install -y openjdk-17-jdk\r",
      "RUN [\"cargo\", \"--version\"]",
      "LABEL a=1 b=\"two words\"",
      "LABEL maintainer someone",
      "ENV JAVA_HOME=/usr/lib/jvm RUSTUP_HOME='/opt/rustup' CARGO_HOME=/opt/cargo",
      "ENV GOPATH /opt/go",
      "ENV PATH=$PATH:/opt/cargo/bin",
      "ENV PATH=\"${PATH}:/opt/a\\ b\"",
      "USER node",
      "# escape=` after an instruction is a comment",
      "RUN echo done \\",
    ].join("\n")), []);
  });

  it("refuses every other instruction and a second FROM", () => {
    for (const keyword of ["COPY", "ADD", "CMD", "ENTRYPOINT", "WORKDIR", "SHELL",
      "ONBUILD", "VOLUME", "EXPOSE", "HEALTHCHECK", "STOPSIGNAL", "MAINTAINER"]) {
      assert.deepEqual(after(`${keyword.toLowerCase()} x`),
        [`- line 2: ${keyword} is not allowed`]);
    }
    assert.deepEqual(after("FROM nibfin"), ["- line 2: only one FROM is allowed"]);
  });

  it("requires FROM nibfin first, with nothing after it", () => {
    const first = "the first instruction must be exactly FROM nibfin";
    for (const text of ["", "RUN x", "FROM node", "FROM nibfin AS a",
      "FROM --platform=linux/arm64 nibfin"]) {
      assert.equal(problems(text)[0], `- line 1: ${first}`);
    }
  });

  it("refuses RUN flags, heredocs and parser directives", () => {
    for (const line of ["RUN --mount=type=cache,target=/x a", "RUN --network=host a",
      "RUN -\\\n-mount=type=secret a", "RUN --security=insecure a"]) {
      assert.deepEqual(after(line),
        ["- line 2: RUN flags such as --mount are not allowed"]);
    }
    for (const line of ["RUN <<EOF", "RUN <<-'EOF' sh", "RUN cat <<\"END\""]) {
      assert.deepEqual(after(line), ["- line 2: heredocs are not allowed"]);
    }
    for (const directive of ["# syntax=docker/dockerfile:1", "#escape=`",
      "# check=skip=all"]) {
      assert.deepEqual(problems(`${directive}\nFROM nibfin\n`),
        ["- line 1: parser directives are not allowed"]);
    }
  });

  it("refuses other variables, a PATH that does not append and own labels", () => {
    const names = "JAVA_HOME, RUSTUP_HOME, CARGO_HOME, GOPATH, PATH";
    const others = ["ENV HOME=/tmp", "ENV GOPATH=/g LD_PRELOAD=/x", "ENV HOME /tmp"];
    for (const line of others) {
      assert.deepEqual(after(line), [`- line 2: ENV may set only ${names}`]);
    }
    for (const line of ["ENV PATH=/x:$PATH", "ENV PATH=$PATH", "ENV PATH=$PATH:",
      "ENV PATH /x", "ENV PATH"]) {
      assert.deepEqual(after(line),
        ["- line 2: ENV PATH may only append: PATH=$PATH:<directories>"]);
    }
    for (const line of ["LABEL io.github.taco3064.nibfin.user=1",
      "LABEL \"IO.GITHUB.TACO3064.NIBFIN.job\"=x", "LABEL $KEY=x"]) {
      assert.match(after(line)[0], /^- line 2: LABEL keys may not/);
    }
  });

  it("reads empty and incomplete value lists", () => {
    assert.deepEqual(after("LABEL"), []);
    assert.deepEqual(after("LABEL \\a=1"), []);
    assert.deepEqual(after("ENV"), []);
    assert.deepEqual(after("LABEL a=1 b"), []);
    assert.match(after("ENV GOPATH=/a PATH")[0], /may only append/);
  });

  it("refuses spaces the builder could read differently, and other encodings", () => {
    const refused = "- line 2: a space character other than ASCII is not allowed " +
      "at the start of a line or after `\\`";
    for (const line of ["\u00a0RUN a", "RUN a \\\u3000", "RUN a \\\f"]) {
      assert.equal(after(line)[0], refused);
    }
    assert.deepEqual(problems("FROM nibfin\nRUN \ufffd"), ["- it is not UTF-8"]);
  });
});

describe("readContainerfile", () => {
  async function repository(files: (workspace: string) => Promise<void>) {
    const dir = await makeTempDir("containerfile-");
    const workspace = await makeWorkspace(dir);
    await files(workspace);
    const git = (...args: string[]) => execFileSync("git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: workspace });
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", "c");
    const log = new JobLog(join(dir, "log"), () => 0);
    return { workspace, log };
  }
  const read = async (
    files: (workspace: string) => Promise<void>,
    git: GitRunner = runGitProcess,
  ) => {
    const { workspace, log } = await repository(files);
    return readContainerfile(git, workspace, log);
  };
  const write = (text: string) => async (workspace: string) => {
    await mkdir(join(workspace, ".nibfin"));
    await writeFile(join(workspace, ".nibfin", "Containerfile"), text);
  };

  it("reads the committed blob, or nothing", async () => {
    const found = await read(write("FROM nibfin\n"));
    assert.equal(found!.text, "FROM nibfin\n");
    assert.match(found!.blob, /^[0-9a-f]{40}$/);
    assert.equal(await read(async () => {}), undefined);
  });

  it("refuses a symlink and a file over 64 KiB", async () => {
    await assert.rejects(read(async (workspace) => {
      await mkdir(join(workspace, ".nibfin"));
      await symlink("/etc/passwd", join(workspace, ".nibfin", "Containerfile"));
    }), /not a regular file/);
    await assert.rejects(read(write("#".repeat(65_537))), /larger than 64 KiB/);
    assert.ok(await read(write("#".repeat(65_536))));
  });

  it("reports a Git failure", async () => {
    await assert.rejects(
      read(async () => {}, () =>
        Promise.resolve({ exitCode: 128, stdout: "", stderr: "broken\n" })),
      { code: "STAGE_GIT_FAILED" },
    );
  });
});
