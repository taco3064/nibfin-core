// `nibfin image-check`: nibfin-host runs it in a container of the official image to
// compare a project image it built with the official one. It is not for people, so
// the usage text does not list it.
import { checkImage } from "../host/image-check.ts";
import type { CliIo } from "./failure.ts";

const options = [
  "--official", "--root", "--official-path", "--project-path", "--workdir",
] as const;

/** How many differences are printed. */
const shown = 20;

export async function runImageCheck(
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const [officialRoot, projectRoot, officialPath, projectPath, workdir] =
    options.map((name) => {
      const index = args.indexOf(name);
      return index === -1 ? undefined : args[index + 1];
    });
  if (officialRoot === undefined || projectRoot === undefined ||
    officialPath === undefined || projectPath === undefined || workdir === undefined) {
    io.stderr.write(`nibfin: image-check needs ${options.join(", ")}\n`);
    return 1;
  }
  const differences = await checkImage({
    officialRoot,
    projectRoot,
    officialPath: officialPath.split(":"),
    projectPath: projectPath.split(":"),
    workdir,
  });
  for (const line of differences.slice(0, shown)) {
    io.stdout.write(`${line}\n`);
  }
  if (differences.length > shown) {
    io.stdout.write(`and ${differences.length - shown} more differences\n`);
  }
  return differences.length === 0 ? 0 : 1;
}
