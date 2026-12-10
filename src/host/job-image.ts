// Which image a job of a repository with a `.nibfin/Containerfile` runs in: the file
// of the job's checkout and the project image built from it.
import { join } from "node:path";
import type { GitRunner } from "../stages/git.ts";
import {
  type Containerfile,
  readContainerfile,
  validateContainerfile,
} from "./containerfile.ts";
import type { HostJob } from "./job.ts";
import type { JobLog } from "./job-log.ts";
import type { ImageInput, ProjectImage, ProjectImages } from "./project-image.ts";

/**
 * The checkout's valid Containerfile, for a job that runs in the project image
 * (R7.20); the other jobs never read it.
 */
export async function containerfileOf(
  { stage, verifyStage }: HostJob,
  git: GitRunner,
  jobDir: string,
  log: JobLog,
): Promise<Containerfile | undefined> {
  if (verifyStage === undefined &&
    !["scope", "shape", "deliver", "review"].includes(stage)) {
    return undefined;
  }
  const found = await readContainerfile(git, join(jobDir, "workspace"), log);
  if (found !== undefined) {
    validateContainerfile(found.text);
  }
  return found;
}

/**
 * The project image of the job's Containerfile. `usageFrom` is told where the job's
 * usage starts when it has no container: at its own build's start, or now when it only
 * waited for other builds, whose time counts for no job of its own (R5.101).
 */
export async function projectImageOf(
  images: ProjectImages,
  job: HostJob,
  input: Omit<ImageInput, "onWait" | "onBuild">,
  now: () => number,
  usageFrom: (time: number | undefined) => void,
): Promise<ProjectImage> {
  let builtFrom: number | undefined;
  let waited = false;
  let image: ProjectImage;
  try {
    image = await images.imageFor(job, {
      ...input,
      onWait: () => (waited = true),
      onBuild: (startedAt) => (builtFrom = startedAt),
    });
  } finally {
    usageFrom(builtFrom ?? (waited ? now() : undefined));
  }
  input.log.line(`Project image: ${image.name} (${image.ref}), ${image.built}`);
  return image;
}
