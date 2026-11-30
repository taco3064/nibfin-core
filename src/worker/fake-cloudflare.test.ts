// Resolves `cloudflare:workers`, which exists only in the Workers runtime, to a small
// fake for tests. Import this module first and the Worker modules dynamically after.
import { registerHooks } from "node:module";

const fakeModule = [
  "export class DurableObject {",
  "  constructor(ctx, env) { this.ctx = ctx; this.env = env; }",
  "}",
].join("\n");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(fakeModule)}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
