import { Eta } from "eta";
import { fileURLToPath } from "node:url";

/** Core's own `templates/workflows/`, shipped beside `src/` and `dist/`. */
export const defaultTemplateDir = fileURLToPath(
  new URL("../../templates/workflows/", import.meta.url),
);

/** Where the rendered file goes in a repository. */
export const workflowDir = ".github/workflows";

const workflowFile = "nibfin-e2e-notify.yml";

/** The `it` object of the template. */
const templateData = {
  /** What the step of Core's JavaScript Action calls. */
  actionUses: "taco3064/nibfin-core/action@main",
};

/** The template read a value that is not set. */
export class TemplateValueError extends Error {
  readonly code = "WORKFLOW_TEMPLATE_VALUE_MISSING";
}

/** Every template value is a string; anything else (`undefined`) is unset. */
function requireValue(value: unknown): string {
  if (typeof value !== "string") {
    throw new TemplateValueError("a workflow template read a value that is not set");
  }
  return value;
}

/**
 * The rendered workflow files, keyed by their path in the repository
 * (`.github/workflows/<file>`) in sorted order. The same template gives the same
 * bytes.
 */
export function renderWorkflows(
  views: string = defaultTemplateDir,
): Record<string, string> {
  const eta = new Eta({
    views,
    autoEscape: false,
    autoTrim: false,
    autoFilter: true,
    filterFunction: requireValue,
  });
  return {
    // Eta adds `.eta` only to a name without an extension.
    [`${workflowDir}/${workflowFile}`]: eta.render(`${workflowFile}.eta`, templateData),
  };
}
