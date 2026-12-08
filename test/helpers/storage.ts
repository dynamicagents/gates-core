import { useStorageReset as resetTo } from "../../src/testing/index.js";
import { testEnv } from "./env.js";

/**
 * `fixtures/schema.sql`, read on the Node side by `vitest.config.ts` and
 * bound into the pool, since a spec in workerd cannot read the host's files.
 */
function schemaSql(): string {
  const sql = testEnv.TEST_SCHEMA_SQL;
  if (typeof sql !== "string") {
    throw new Error("TEST_SCHEMA_SQL is not bound: see vitest.config.ts");
  }
  return sql;
}

/**
 * Wipe storage and apply the fixture before every test in the calling file:
 * `useStorageReset` from `./testing`, over this repo's own fixture. Call it
 * directly under the imports, above every other hook.
 */
export function useStorageReset(): void {
  resetTo(schemaSql());
}
