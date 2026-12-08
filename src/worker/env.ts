import { env } from "cloudflare:workers";
import type { GateEnv } from "../contract/env.js";

/**
 * The bindings core reads, from the isolate's `env`.
 *
 * `env` is typed as the ambient `Cloudflare.Env`, which this package generates
 * empty on purpose (`--include-env=false`, see `tsconfig.json`): a published
 * package cannot know a deployment's bindings. The assertion narrows it to the
 * structural slice core reads, which the deploying gatekeeper's own `Env`
 * satisfies; it is the one place core names that slice against the runtime.
 */
export function gateEnv(): GateEnv {
  return env as GateEnv;
}
