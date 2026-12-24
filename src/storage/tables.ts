/**
 * How a Durable Object of a gate keeps tables: plain SQL on its own SQLite,
 * through a tagged template, and an ordered list of steps per owner that
 * creates them and later changes them. Core's registry
 * (`src/storage/registry.ts`) and an adapter's own object both keep theirs so.
 */

/**
 * What a column holds and a statement binds. A Durable Object's SQLite binds no
 * boolean, so one is stored as 0 or 1.
 */
export type SqlValue = string | number | null;

/** Runs one statement, each `${value}` bound rather than spliced. */
export type Sql = <T = Record<string, SqlValue>>(
  strings: TemplateStringsArray,
  ...values: SqlValue[]
) => T[];

/** The {@link Sql} of an object's storage. */
export function sqlOf(storage: DurableObjectStorage): Sql {
  return <T>(strings: TemplateStringsArray, ...values: SqlValue[]) =>
    storage.sql.exec(strings.join("?"), ...values).toArray() as T[];
}

/**
 * The {@link Sql} of core's own ledgers: a row comes back under the names its
 * reader uses, `task_id` in a table as `taskId`, so a column is named in its
 * table and in its row's type and nowhere between.
 */
export function camelSqlOf(storage: DurableObjectStorage): Sql {
  const sql = sqlOf(storage);
  return <T>(strings: TemplateStringsArray, ...values: SqlValue[]) =>
    sql(strings, ...values).map(camelKeys) as T[];
}

function camelKeys(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      value
    ])
  );
}

/** One change to an owner's tables. */
export type TableStep = (sql: Sql) => void;

/**
 * Bring `owner`'s tables up to date: run the steps this object has not run yet,
 * in order, and record how many it has. Call it in the object's constructor,
 * before anything reads the tables.
 *
 * - **The owner is the name of its main table**, and is never renamed once
 *   released. Table names are already unique in an object, so no two owners in
 *   it can share one; two that did would share a version, and the second's
 *   tables would never be created. A renamed owner starts over at step one.
 * - **A released step is never edited**, because an object that ran it will not
 *   run it again. A change to a table is a new step at the end of the list.
 * - All in one transaction, so a step that throws leaves the tables and the
 *   recorded version as they were, and the object fails to start.
 * - An object can have run more steps than this code knows, while old and new
 *   code overlap in a deploy. It is left as it is, so a step has to leave the
 *   tables usable by the release before it.
 *
 * The version is a row per owner, in `da_schema`, because a Durable Object's
 * SQLite refuses `PRAGMA user_version` and one object can hold several owners.
 */
export function applySteps(
  storage: DurableObjectStorage,
  owner: string,
  steps: readonly TableStep[]
): void {
  const sql = sqlOf(storage);
  storage.transactionSync(() => {
    sql`CREATE TABLE IF NOT EXISTS da_schema (
      owner TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    )`;
    const version =
      sql<{ version: number }>`
        SELECT version FROM da_schema WHERE owner = ${owner}`[0]?.version ?? 0;
    if (version >= steps.length) return;
    for (const step of steps.slice(version)) step(sql);
    sql`INSERT INTO da_schema (owner, version) VALUES (${owner}, ${steps.length})
      ON CONFLICT (owner) DO UPDATE SET version = excluded.version`;
  });
}
