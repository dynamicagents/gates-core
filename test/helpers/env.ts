import { env } from "cloudflare:workers";
import type { GateEnv } from "../../src/contract/env.js";

/**
 * The pool's `env`, typed with the bindings the specs use. The package's
 * ambient `Env` is generated empty on purpose (see `tsconfig.json`), so a
 * stray `env.DB` in `src/` fails to typecheck; specs read bindings through
 * this instead of widening that type for everyone.
 */
export const testEnv = env as GateEnv & { TEST_SCHEMA_SQL?: unknown };
