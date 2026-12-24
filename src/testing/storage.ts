import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach } from "vitest";
import { registry } from "../storage/stub.js";
import type { SqlValue } from "../storage/tables.js";

/**
 * Wipe every Durable Object before every test in the calling file, the registry
 * among them. The next call to it finds it new, with its tables created and the
 * installed adapter's built-ins declared, so install the adapter first.
 *
 * Call it once at the top of a spec, directly under the imports and above
 * every other hook: hooks run in registration order, so a `beforeEach`
 * registered after it seeds onto a clean slate rather than being wiped by it.
 *
 * A per-file declaration rather than a global hook, so a spec that never touches
 * storage does not pay for it.
 */
export function useStorageReset(): void {
  beforeEach(() => reset());
}

/**
 * Run one statement on the registry's own SQLite and return its rows: for a
 * spec to age a row, or to write or read what no exported function can. Its
 * tables are created in `src/storage/`.
 */
export function registrySql<T = Record<string, SqlValue>>(
  query: string,
  ...bindings: SqlValue[]
): Promise<T[]> {
  return runInDurableObject(
    registry(),
    (_registry, state) =>
      state.storage.sql.exec(query, ...bindings).toArray() as T[]
  );
}
