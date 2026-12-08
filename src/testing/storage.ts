import { reset } from "cloudflare:test";
import { beforeEach } from "vitest";
import { gateEnv } from "../worker/env.js";

/**
 * The marker between statements in a schema dump, the one drizzle's migrations
 * use. A SQL comment, so the file stays runnable by any SQLite tool, and a
 * split on it is exact where splitting on `;` would have to parse strings.
 */
export const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

/**
 * The statements of a schema dump, in order. Comment lines leading a statement
 * (a file header) are dropped, and so is a chunk left empty by that.
 */
export function schemaStatements(sql: string): string[] {
  return sql
    .split(STATEMENT_BREAKPOINT)
    .map((chunk) => {
      const lines = chunk.trim().split("\n");
      while (lines.length > 0 && lines[0].trimStart().startsWith("--")) {
        lines.shift();
      }
      return lines.join("\n").trim();
    })
    .filter((statement) => statement.length > 0);
}

/**
 * Wipe D1 and Durable Object storage, then apply `sql`, before every test in
 * the calling file.
 *
 * `sql` is a schema dump with statements separated by
 * {@link STATEMENT_BREAKPOINT}: what the deploying gatekeeper's migrations
 * leave in a fresh database, tables and seed rows. A consumer reads it on the
 * Node side of its vitest config and hands it to the pool as a binding, since
 * a spec running in workerd cannot read the host's files.
 *
 * Call it once at the top of a spec, directly under the imports and above
 * every other hook: hooks run in registration order, so a `beforeEach`
 * registered after it seeds onto a clean slate rather than being wiped by it.
 *
 * A per-file declaration rather than a global hook, because the replay costs
 * real time per test, which a spec that never touches storage should not pay.
 */
export function useStorageReset(sql: string): void {
  const statements = schemaStatements(sql);
  if (statements.length === 0) {
    throw new Error("useStorageReset: the schema dump holds no statements");
  }
  beforeEach(async () => {
    await reset();
    const db = gateEnv().DB;
    await db.batch(statements.map((statement) => db.prepare(statement)));
  });
}
