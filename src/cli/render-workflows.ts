import { parseArgs } from "node:util";
import { renderWorkflows } from "../workflows/index.ts";
import { type CliIo, printFailure } from "./failure.ts";

/**
 * `nibfin render-workflows`: prints the rendered workflow files as one JSON object,
 * `{ ".github/workflows/<file>": "<content>", … }` with sorted keys. It takes no
 * argument and reads only the templates: no environment, token or network. An
 * argument or a template error prints the reason to stderr, nothing to stdout, and
 * exits 1.
 */
export function renderWorkflowsCommand(
  args: readonly string[],
  io: CliIo,
  views?: string,
): number {
  let output: string;
  try {
    parseArgs({ args: [...args], options: {}, strict: true, allowPositionals: false });
    output = `${JSON.stringify(renderWorkflows(views))}\n`;
  } catch (error) {
    printFailure(io, error);
    return 1;
  }
  io.stdout.write(output);
  return 0;
}
