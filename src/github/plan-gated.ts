const planMessage = /\bupgrade to github pro\b|\bmake this repository public\b/i;

/**
 * Whether GitHub refused because the repository's plan does not include the feature,
 * as it does for the rulesets of a private repository on a free plan.
 */
export function isPlanGated(status: number | undefined, message: string | undefined) {
  return status === 403 && message !== undefined && planMessage.test(message);
}
