import type { MessageRef } from "../contract/conversation.js";
import type { AgentTaskRow } from "./agent-tasks.js";
import { applySteps, sqlOf, type Sql, type TableStep } from "./tables.js";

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
  },
  (sql) => {
    sql`CREATE TABLE da_stop_workflow_tasks (
      instance_id TEXT PRIMARY KEY NOT NULL,
      tasks_json TEXT NOT NULL,
      stopped_at INTEGER NOT NULL
    ) WITHOUT ROWID`;
  }
];

/** The stops table, inside the registry. */
export class Stops {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "da_stops", STEPS);
    this.#sql = sqlOf(storage);
  }

  save({ channelId, messageId }: MessageRef): void {
    this.#sql`
      INSERT INTO da_stops (channel_id, message_id, stopped_at)
      VALUES (${channelId}, ${messageId}, ${Date.now()})
      ON CONFLICT DO UPDATE SET stopped_at = excluded.stopped_at`;
  }

  /** The exact fan-out a workflow stopped, if this is a replay of that write. */
  workflowTasks(instanceId: string): AgentTaskRow[] | undefined {
    const [row] = this.#sql<{ tasksJson: string }>`
      SELECT tasks_json FROM da_stop_workflow_tasks WHERE instance_id = ${instanceId}`;
    return row ? (JSON.parse(row.tasksJson) as AgentTaskRow[]) : undefined;
  }

  saveWorkflowTasks(instanceId: string, tasks: AgentTaskRow[]): void {
    this.#sql`
      INSERT INTO da_stop_workflow_tasks (instance_id, tasks_json, stopped_at)
      VALUES (${instanceId}, ${JSON.stringify(tasks)}, ${Date.now()})`;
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
    const cutoff = Date.now() - olderThanSeconds * 1000;
    this.#sql`
      DELETE FROM da_stops WHERE stopped_at < ${cutoff}`;
    this.#sql`
      DELETE FROM da_stop_workflow_tasks WHERE stopped_at < ${cutoff}`;
  }
}
