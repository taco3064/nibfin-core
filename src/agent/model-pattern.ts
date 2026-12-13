// The model names Nibfin accepts in settings and records. It imports nothing, so the
// Worker bundles it to check the usage records Core writes.

/**
 * A model name Core accepts from settings. It starts with a letter or digit and holds
 * no whitespace, so it cannot become another CLI option. Whether the model exists is
 * for the CLI to say.
 */
export const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,99}$/;
