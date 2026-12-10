// A repository's `.nibfin/Containerfile` (Proposal R7.18): read from the Git objects
// of the checkout the host made, so no symlink in the working tree is followed, and
// checked before Podman sees it. An invalid file is invalid settings (R7.2).
import { childEnvironment } from "../agent/environment.ts";
import { ConfigError } from "../config/errors.ts";
import type { GitRunner } from "../stages/git.ts";
import { HostError } from "./errors.ts";
import type { JobLog } from "./job-log.ts";
import { labelPrefix } from "./podman.ts";
import { projectVariables } from "./official-layout.ts";

export const containerfilePath = ".nibfin/Containerfile";
const maxBytes = 64 * 1024;

export interface Containerfile {
  /** The Git blob sha. */
  blob: string;
  text: string;
}

function invalid(problems: readonly string[]): ConfigError {
  const list = problems.map((problem) => `- ${problem}`).join("\n");
  return new ConfigError("CONFIG_INVALID", `${containerfilePath} is invalid:\n${list}`);
}

/** The file of the checkout's commit, or `undefined` when it has none. */
export async function readContainerfile(
  git: GitRunner,
  workspace: string,
  log: JobLog,
): Promise<Containerfile | undefined> {
  const read = async (...args: string[]) => {
    const env = childEnvironment(process.env, { GIT_TERMINAL_PROMPT: "0" });
    const all = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", ...args];
    const output = await git({ args: all, cwd: workspace, env });
    if (output.exitCode !== 0) {
      const what = `git ${args[0]} ${containerfilePath}`;
      throw new HostError("STAGE_GIT_FAILED", `${what} failed: ${output.stderr.trim()}`);
    }
    return output.stdout;
  };
  const entry = await read("ls-tree", "HEAD", "--", containerfilePath);
  if (entry.trim() === "") {
    log.line(`No ${containerfilePath}: the official image`);
    return undefined;
  }
  const [mode, , blob] = entry.split(/\s+/);
  if (mode !== "100644" && mode !== "100755") {
    throw invalid(["it is not a regular file"]);
  }
  if (Number(await read("cat-file", "-s", blob)) > maxBytes) {
    throw invalid(["it is larger than 64 KiB"]);
  }
  const text = await read("cat-file", "blob", blob);
  log.line(`${containerfilePath}: blob ${blob}`);
  return { blob, text };
}

interface Instruction {
  /** The line it starts on. */
  line: number;
  keyword: string;
  rest: string;
}

/** Blank or a comment, in the ASCII whitespace the builder knows too. */
const ignored = /^[ \t\r\v\f]*(#|$)/;
const continuation = /\\[ \t]*\r?$/;
/** Whitespace that the builder and this parser could read differently. */
const otherSpace = "[\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f" +
  "\\u205f\\u3000\\ufeff]";
const ambiguous = new RegExp(
  `^[ \\t\\r\\v\\f]*${otherSpace}|\\\\[ \\t\\r\\v\\f]*${otherSpace}\\s*$` +
  "|\\\\[ \\t]*[\\v\\f][ \\t\\v\\f]*\\r?$",
);

function instructions(text: string, problems: string[]): Instruction[] {
  const found: Instruction[] = [];
  let pending: { line: number; text: string } | undefined;
  const finish = () => {
    if (pending === undefined) {
      return;
    }
    const [, keyword = "", rest = ""] = /^\s*(\S*)\s*([\s\S]*?)\s*$/.exec(pending.text)!;
    found.push({ line: pending.line, keyword: keyword.toUpperCase(), rest });
    pending = undefined;
  };
  for (const [index, raw] of text.replace(/^﻿/, "").split("\n").entries()) {
    const line = index + 1;
    if (ambiguous.test(raw)) {
      problems.push(`line ${line}: a space character other than ASCII is not allowed ` +
        "at the start of a line or after `\\`");
    }
    if (ignored.test(raw)) {
      if (found.length === 0 && pending === undefined &&
        /^\s*#\s*[\w-]+\s*=/.test(raw)) {
        problems.push(`line ${line}: parser directives are not allowed`);
      }
      continue;
    }
    const continued = continuation.test(raw);
    const part = continued ? raw.replace(continuation, "") : raw.replace(/\r$/, "");
    pending = { line: pending?.line ?? line, text: (pending?.text ?? "") + part };
    if (!continued) {
      finish();
    }
  }
  finish();
  return found;
}

/** The words of a value list, split on blanks outside quotes, quotes removed. */
function words(text: string): string[] {
  const found: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (char === "\\" && quote !== "'") {
      at += 1;
      word = (word ?? "") + text.charAt(at);
    } else if (char === quote) {
      quote = "";
    } else if (quote === "" && (char === "\"" || char === "'")) {
      quote = char;
      word ??= "";
    } else if (quote === "" && /[ \t\r\v\f]/.test(char)) {
      if (word !== undefined) {
        found.push(word);
      }
      word = undefined;
    } else {
      word = (word ?? "") + char;
    }
  }
  return word === undefined ? found : [...found, word];
}

/** The `key=value` pairs of `ENV` or `LABEL`, in either of their two forms. */
function pairs(rest: string): Array<[string, string | undefined]> {
  const list = words(rest);
  if (list.length > 0 && !list[0].includes("=")) {
    return [[list[0], list.length > 1 ? list.slice(1).join(" ") : undefined]];
  }
  return list.map((word) => {
    const at = word.indexOf("=");
    return at === -1 ? [word, undefined] : [word.slice(0, at), word.slice(at + 1)];
  });
}

function envProblems(rest: string): string[] {
  return pairs(rest).flatMap(([key, value]) => {
    if (!(projectVariables as readonly string[]).includes(key)) {
      return [`ENV may set only ${projectVariables.join(", ")}`];
    }
    return key === "PATH" && !/^(\$PATH|\$\{PATH\}):./.test(value ?? "")
      ? ["ENV PATH may only append: PATH=$PATH:<directories>"]
      : [];
  });
}

function labelProblems(rest: string): string[] {
  return pairs(rest).flatMap(([key]) =>
    key.includes("$") || key.toLowerCase().startsWith(labelPrefix)
      ? [`LABEL keys may not hold a variable or start with ${labelPrefix}`]
      : []);
}

function problemsOf({ keyword, rest }: Instruction): string[] {
  if (/<<-?["']?\w/.test(rest)) {
    return ["heredocs are not allowed"];
  }
  switch (keyword) {
    case "RUN":
      return rest.startsWith("--") ? ["RUN flags such as --mount are not allowed"] : [];
    case "USER":
    case "ARG":
      return [];
    case "LABEL":
      return labelProblems(rest);
    case "ENV":
      return envProblems(rest);
    case "FROM":
      return ["only one FROM is allowed"];
    default:
      return [`${keyword} is not allowed`];
  }
}

/** Throws `CONFIG_INVALID` with every problem of the file by line. */
export function validateContainerfile(text: string): void {
  const problems: string[] = [];
  if (text.includes("�")) {
    throw invalid(["it is not UTF-8"]);
  }
  const [first, ...others] = instructions(text, problems);
  if (first?.keyword !== "FROM" || first.rest !== "nibfin") {
    problems.push(`line ${first?.line ?? 1}: the first instruction must be exactly ` +
      "FROM nibfin");
  }
  for (const instruction of others) {
    problems.push(...problemsOf(instruction).map(
      (problem) => `line ${instruction.line}: ${problem}`));
  }
  if (problems.length > 0) {
    throw invalid(problems);
  }
}
