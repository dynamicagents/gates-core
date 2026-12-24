import type { MessageRef } from "../contract/conversation.js";
import { registry } from "./stub.js";
import { applySteps, sqlOf, type Sql, type TableStep } from "./tables.js";

/**
 * The messages that show agents working on them (`GateAdapter.workStarted`).
 *
 * What a message shows is state on the platform, which outlives whatever was to
 * take it off: an isolate that stopped, a call the platform refused, an agent
 * unregistered with its tasks. So a message is kept here until taking it off has
 * worked, and the registry's alarm looks again at each one still here.
 */
const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE da_working_messages (
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      shown_at INTEGER NOT NULL DEFAULT (unixepoch()),
      check_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, message_id)
    ) WITHOUT ROWID`;
    sql`CREATE INDEX da_working_messages_check_at
      ON da_working_messages (check_at)`;
  }
];

/**
 * The first look at a message, and the least time between two. It also covers
 * the stretch before a message's tasks are recorded, when none being open does
 * not mean its work has ended: sending it onto the tasks its thread already has
 * comes first, and can take minutes with an agent slow to answer.
 */
const FIRST_CHECK_SECONDS = 15 * 60;

/** The working-message table, inside the registry. */
export class WorkingMessages {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "da_working_messages", STEPS);
    this.#sql = sqlOf(storage);
  }

  save({ channelId, messageId }: MessageRef): void {
    this.#sql`
      INSERT INTO da_working_messages (channel_id, message_id, check_at)
      VALUES (${channelId}, ${messageId}, unixepoch() + ${FIRST_CHECK_SECONDS})
      ON CONFLICT DO NOTHING`;
  }

  /** When the alarm next has a message to look at, in unix seconds. */
  nextDue(): number | null {
    const [row] = this.#sql<{ due: number | null }>`
      SELECT min(check_at) AS due FROM da_working_messages`;
    return row?.due ?? null;
  }

  /**
   * The messages to look at now, each put off until it has shown its work for
   * twice as long: one the platform will never take it off is asked about ever
   * more rarely.
   */
  takeDue(): MessageRef[] {
    return this.#sql<{ channel_id: string; message_id: string }>`
      UPDATE da_working_messages SET check_at =
        unixepoch() + max(${FIRST_CHECK_SECONDS}, unixepoch() - shown_at)
      WHERE check_at <= unixepoch()
      RETURNING channel_id, message_id`.map((row) => ({
      channelId: row.channel_id,
      messageId: row.message_id
    }));
  }

  /** Look at these at the next alarm. */
  checkNow(messages: readonly MessageRef[]): void {
    for (const { channelId, messageId } of messages) {
      this.#sql`
        UPDATE da_working_messages SET check_at = unixepoch()
        WHERE channel_id = ${channelId} AND message_id = ${messageId}`;
    }
  }

  delete({ channelId, messageId }: MessageRef): void {
    this.#sql`
      DELETE FROM da_working_messages
      WHERE channel_id = ${channelId} AND message_id = ${messageId}`;
  }

  sweep(olderThanSeconds: number): void {
    this.#sql`
      DELETE FROM da_working_messages
      WHERE shown_at < unixepoch() - ${olderThanSeconds}`;
  }
}

/** Keep that a message shows agents working on it. */
export async function saveWorkingMessage(message: MessageRef): Promise<void> {
  await registry().saveWorkingMessage(message);
}

/** The messages whose work may have ended without what they show coming off. */
export async function takeDueWorkingMessages(): Promise<MessageRef[]> {
  return registry().takeDueWorkingMessages();
}

/** The message shows its work no more. */
export async function deleteWorkingMessage(message: MessageRef): Promise<void> {
  await registry().deleteWorkingMessage(message);
}
