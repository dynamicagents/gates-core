import type { MessageRef } from "../contract/conversation.js";
import { applySteps, camelSqlOf, type Sql, type TableStep } from "./tables.js";

/**
 * When a person last stopped each message, in unix milliseconds.
 *
 * A message shows that it can be stopped before its tasks are recorded, and one
 * may start a task long after its others, once an agent refuses to be joined. So
 * a stop that finds nothing to end, or not everything, is kept, and
 * `GateRegistry` records no task for a message stopped since it came. The time
 * is what tells such a message from a later one with the same id, an edit say.
 */
const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE da_stops (
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      stopped_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, message_id)
    ) WITHOUT ROWID`;
  }
];

/** The stops table, inside the registry. */
export class Stops {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "da_stops", STEPS);
    this.#sql = camelSqlOf(storage);
  }

  save({ channelId, messageId }: MessageRef): void {
    this.#sql`
      INSERT INTO da_stops (channel_id, message_id, stopped_at)
      VALUES (${channelId}, ${messageId}, ${Date.now()})
      ON CONFLICT DO UPDATE SET stopped_at = excluded.stopped_at`;
  }

  /** Whether a message was stopped at `at`, in unix milliseconds, or since. */
  hasSince({ channelId, messageId }: MessageRef, at: number): boolean {
    return (
      this.#sql`
        SELECT 1 FROM da_stops
        WHERE channel_id = ${channelId} AND message_id = ${messageId}
          AND stopped_at >= ${at}`.length > 0
    );
  }

  sweep(olderThanSeconds: number): void {
    this.#sql`
      DELETE FROM da_stops
      WHERE stopped_at < ${Date.now() - olderThanSeconds * 1000}`;
  }
}
