import { gateOptions } from "../worker/install.js";
import { registry } from "./stub.js";
import { applySteps, sqlOf, type Sql, type TableStep } from "./tables.js";

/**
 * What {@link AgentTaskRow.startedBy} holds when no person started the task.
 * Every row answers "who asked for this?", and these are the two ways the
 * answer is nobody:
 *
 * - {@link STARTED_BY_PROCESS}: the gate itself fed the turn in. A feed turn for
 *   an edited or deleted message carries the *authored* message's user rather
 *   than the actor's, so there is no one on it who asked for the work.
 * - {@link STARTED_BY_UNKNOWN}: nobody was recorded. Only a row carried over
 *   from before a gate recorded who started a task reads so; no live write path
 *   produces it.
 *
 * Neither is shaped like a Slack user id (`U…`/`W…`, uppercase), which is what
 * makes them safe to store in a column read for a mention: the adapter only
 * mentions a value of that shape, so a sentinel can never ping anyone. Keep that
 * true of any value added here.
 */
export const STARTED_BY_PROCESS = "process";
export const STARTED_BY_UNKNOWN = "unknown";

/**
 * A pending agent task: the correlation store for async A2A push notifications.
 * A dispatch does not block for the reply. It sends a per-dispatch validation
 * `token` in the A2A `pushNotificationConfig`, the agent returns a Task
 * immediately, and later POSTs Tasks back to `/a2a/notifications`: one or more
 * intermediate progress updates (non-terminal `state`) followed by a terminal
 * Task. This row is how the callback recovers where to post (channel/thread) and
 * which 🛑 to clear (`eventId`). How the agent is rendered is resolved at
 * delivery time via `agentRenderIdentity`, never carried over from dispatch.
 *
 * The row stays `pending` across intermediate updates and is marked `completed`
 * only by the terminal callback (which then clears the 🛑); rows are swept in the
 * maintenance workflow.
 *
 * Its shape is frozen: an adapter's Workflows cache these rows as step outputs
 * and replay them under later code.
 */
export interface AgentTaskRow {
  /** Gate-generated per-dispatch validation token, which the agent echoes back. */
  token: string;
  /** The A2A Task id from the accept response; null until the accept returns. */
  taskId: string | null;
  agentName: string;
  channelId: string;
  /**
   * The platform's id of the trigger message (a Slack `ts`, say): the correlation
   * key a stop uses to find this task's fan-out, because a stop names only the
   * message it was put on. Required: a row without one could never be canceled.
   */
  messageId: string;
  /** Thread to reply into; null = post at channel top-level. */
  replyThreadId: string | null;
  /**
   * The thread the task belongs to, as the adapter keyed it
   * (`ConversationRef.threadKey`): what a later message is matched against to
   * join this task instead of starting one beside it. Stored, not rebuilt from
   * the two fields above, because only the adapter knows how it keys a thread:
   * the reply thread, or else the message, is one adapter's answer, not every
   * adapter's.
   */
  threadKey: string;
  /** The platform's event id of the trigger message, which its 🛑 is keyed by. */
  eventId: string;
  /**
   * The platform's user who started this task: the sender of the message that woke
   * the agent. The one thing it is for is mentioning that person when their
   * agent comes back with a question for a human, so the question reaches
   * whoever asked for the work rather than waiting in a thread nobody is
   * watching.
   *
   * It comes from the platform's authenticated envelope and from nowhere else,
   * never from the agent's own HITL form, so the line the gate writes in its own
   * voice names somebody the agent did not choose. It is written once, at
   * dispatch, so a task continued by somebody else still mentions the person who
   * started it.
   *
   * A task nobody started says so with a sentinel ({@link STARTED_BY_PROCESS} /
   * {@link STARTED_BY_UNKNOWN}) rather than a null, and the column has no
   * default: a write path that forgot who started the task fails instead of
   * quietly storing `unknown`.
   */
  startedBy: string;
  /**
   * The A2A `contextId` this task was started with. It is decided once, when the
   * row is recorded, from the agent's context scope at that moment, and it is
   * what every message onto the task carries: the dispatch and each join. A join
   * reads it here rather than building one, so it stays in its task's context
   * whatever the agent's scope has become since. That has to hold exactly: an
   * agent refuses a message whose `contextId` is not its task's.
   */
  contextId: string;
  /**
   * `pending` until a terminal callback posts (or classifies no-reply) and marks
   * it `completed`. `awaiting-input` is the parked state while a
   * human-in-the-loop prompt is open (see `src/storage/hitl-forms.ts`): the row
   * is non-terminal (so the fan-out stays undrained and 🛑 still cancels) but
   * every `pending`-conditional mutator is a safe no-op until
   * {@link resumeFromInput} flips it back to `pending`. `canceled` is the other
   * terminal state, one value for both triggers: a human's 🛑 and the gate's own
   * processing-deadline cancel. *Which* fired is in the `[cancel] canceling task`
   * log line, since the actor is not stored.
   */
  status: "pending" | "awaiting-input" | "completed" | "canceled";
  /**
   * A stop was requested (via the 🛑 reaction) before this task's accept
   * returned its taskId. The dispatch honors it the moment the taskId is known
   * (or skips the send entirely if seen first). 0/1.
   */
  cancelRequested: number;
  /**
   * Last gate-controlled reason a callback was rejected (auth/malformed),
   * captured for the reaction backstop to surface. Never holds remote payload.
   */
  lastError: string | null;
  /**
   * Comma-delimited list of intermediate-update `messageId`s already received
   * from the agent, so an at-least-once push retry doesn't double-post it.
   */
  receivedMessageIds: string | null;
  createdAt: number;
  completedAt: number | null;
}

const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE da_agent_tasks (
      token TEXT PRIMARY KEY NOT NULL,
      task_id TEXT,
      agent_name TEXT NOT NULL REFERENCES da_agents (name),
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      reply_thread_id TEXT,
      thread_key TEXT NOT NULL,
      event_id TEXT NOT NULL,
      started_by TEXT NOT NULL,
      context_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      received_message_ids TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      completed_at INTEGER
    )`;
    sql`CREATE INDEX da_agent_tasks_created_at ON da_agent_tasks (created_at)`;
    // Reverse lookup for a stop: (channel, trigger message) to its open tasks.
    sql`CREATE INDEX da_agent_tasks_message
      ON da_agent_tasks (channel_id, message_id)`;
    // Drain check: every task leaving the pending set asks "any sibling left for
    // this event?", so this runs once more than there are tasks in a fan-out,
    // which makes it the table's hottest read.
    sql`CREATE INDEX da_agent_tasks_event ON da_agent_tasks (event_id)`;
    // Join lookup: the task an agent still has open in a thread.
    sql`CREATE INDEX da_agent_tasks_thread
      ON da_agent_tasks (agent_name, channel_id, thread_key)`;
  }
];

/**
 * Statuses a task can never leave. Everything else (`pending`, `awaiting-input`)
 * is still in flight: it keeps the fan-out undrained, keeps the 🛑 alive, and
 * still accepts callbacks.
 *
 * Read this as the definition of "done" — the pending-task queries below exclude
 * it, and the notification boundaries drop any callback that arrives against it.
 * Adding a terminal state means adding it here and nowhere else.
 */
const TERMINAL_TASK_STATUSES: AgentTaskRow["status"][] = [
  "completed",
  "canceled"
];

/** {@link TERMINAL_TASK_STATUSES} as a statement binds it, for `json_each`. */
const TERMINAL = JSON.stringify(TERMINAL_TASK_STATUSES);

/**
 * Whether a task is over. The notification boundaries ask this before routing a
 * callback: a reply that arrives after the task was delivered, stopped, or timed
 * out is dropped rather than posted.
 */
export function isTerminalTaskStatus(status: AgentTaskRow["status"]): boolean {
  return TERMINAL_TASK_STATUSES.includes(status);
}

/** Everything captured at dispatch so the async callback can correlate, route, and collect. */
export interface CreateAgentTaskInput {
  /** Gate-generated push-notification validation token (PK, echoed by the remote). */
  token: string;
  /** Agent-assigned A2A Task id from the accept response (null if omitted). */
  taskId: string | null;
  agentName: string;
  channelId: string;
  /** The platform's id of the trigger message: the correlation key for a stop. */
  messageId: string;
  /** Thread to reply into; null = post at channel top-level. */
  replyThreadId: string | null;
  /**
   * The thread the task belongs to, as the adapter keyed it
   * (`ConversationRef.threadKey`): what {@link getOpenAgentTaskInThread} matches.
   */
  threadKey: string;
  eventId: string;
  /**
   * Who started this task: see {@link AgentTaskRow.startedBy}. Required, like
   * the column: naming nobody is a decision the caller makes, with a sentinel.
   */
  startedBy: string;
  /**
   * The A2A `contextId` the task is started with, which its dispatch and every
   * join then send: see {@link AgentTaskRow.contextId}. Required, like the column:
   * `contextIdFor` in `src/dispatch/dispatch.ts` decides it.
   */
  contextId: string;
}

interface StoredAgentTask {
  token: string;
  task_id: string | null;
  agent_name: string;
  channel_id: string;
  message_id: string;
  reply_thread_id: string | null;
  thread_key: string;
  event_id: string;
  started_by: string;
  context_id: string;
  status: AgentTaskRow["status"];
  cancel_requested: number;
  last_error: string | null;
  received_message_ids: string | null;
  created_at: number;
  completed_at: number | null;
}

function toAgentTaskRow(row: StoredAgentTask): AgentTaskRow {
  return {
    token: row.token,
    taskId: row.task_id,
    agentName: row.agent_name,
    channelId: row.channel_id,
    messageId: row.message_id,
    replyThreadId: row.reply_thread_id,
    threadKey: row.thread_key,
    eventId: row.event_id,
    startedBy: row.started_by,
    contextId: row.context_id,
    status: row.status,
    cancelRequested: row.cancel_requested,
    lastError: row.last_error,
    receivedMessageIds: row.received_message_ids,
    createdAt: row.created_at,
    completedAt: row.completed_at
  };
}

/**
 * The task table, inside the registry.
 *
 * **Every transition is a guarded write**: the statement's own `WHERE` decides,
 * and the rows it returns are the verdict. Each method says what its verdict
 * means at the exported function that forwards to it.
 */
export class AgentTasks {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "da_agent_tasks", STEPS);
    this.#sql = sqlOf(storage);
  }

  create(task: CreateAgentTaskInput): void {
    this.#sql`
      INSERT INTO da_agent_tasks (
        token, task_id, agent_name, channel_id, message_id, reply_thread_id,
        thread_key, event_id, started_by, context_id
      ) VALUES (
        ${task.token}, ${task.taskId}, ${task.agentName}, ${task.channelId},
        ${task.messageId}, ${task.replyThreadId}, ${task.threadKey},
        ${task.eventId}, ${task.startedBy}, ${task.contextId}
      )
      ON CONFLICT DO NOTHING`;
  }

  pendingByMessage(channelId: string, messageId: string): AgentTaskRow[] {
    return this.#sql<StoredAgentTask>`
      SELECT * FROM da_agent_tasks
      WHERE channel_id = ${channelId} AND message_id = ${messageId}
        AND status NOT IN (SELECT value FROM json_each(${TERMINAL}))`.map(
      toAgentTaskRow
    );
  }

  openInThread(
    agentName: string,
    channelId: string,
    threadKey: string
  ): AgentTaskRow | null {
    const [row] = this.#sql<StoredAgentTask>`
      SELECT * FROM da_agent_tasks
      WHERE agent_name = ${agentName} AND channel_id = ${channelId}
        AND thread_key = ${threadKey}
        AND status NOT IN (SELECT value FROM json_each(${TERMINAL}))
      ORDER BY created_at DESC
      LIMIT 1`;
    return row ? toAgentTaskRow(row) : null;
  }

  byToken(token: string): AgentTaskRow | null {
    const [row] = this.#sql<StoredAgentTask>`
      SELECT * FROM da_agent_tasks WHERE token = ${token}`;
    return row ? toAgentTaskRow(row) : null;
  }

  pendingByEventId(eventId: string): AgentTaskRow[] {
    return this.#sql<StoredAgentTask>`
      SELECT * FROM da_agent_tasks
      WHERE event_id = ${eventId}
        AND status NOT IN (SELECT value FROM json_each(${TERMINAL}))`.map(
      toAgentTaskRow
    );
  }

  pendingWithDeadlinesByEventId(
    eventId: string
  ): PendingAgentTaskWithDeadline[] {
    return this.#sql<StoredAgentTask & { task_deadline_seconds: number }>`
      SELECT t.*, a.task_deadline_seconds FROM da_agent_tasks t
      JOIN da_agents a ON a.name = t.agent_name
      WHERE t.event_id = ${eventId}
        AND t.status NOT IN (SELECT value FROM json_each(${TERMINAL}))`.map(
      (row) => ({
        task: toAgentTaskRow(row),
        deadlineSeconds: row.task_deadline_seconds
      })
    );
  }

  setTaskId(token: string, taskId: string): boolean {
    const [row] = this.#sql<{ cancel_requested: number }>`
      UPDATE da_agent_tasks SET task_id = ${taskId}
      WHERE token = ${token}
        AND status NOT IN (SELECT value FROM json_each(${TERMINAL}))
      RETURNING cancel_requested`;
    return row?.cancel_requested === 1;
  }

  markCancelRequested(token: string): MarkCancelResult {
    const [row] = this.#sql<{ task_id: string | null }>`
      UPDATE da_agent_tasks SET cancel_requested = 1
      WHERE token = ${token}
        AND status NOT IN (SELECT value FROM json_each(${TERMINAL}))
      RETURNING task_id`;
    return row
      ? { matched: true, taskId: row.task_id }
      : { matched: false, taskId: null };
  }

  recordError(token: string, message: string): void {
    this.#sql`
      UPDATE da_agent_tasks SET last_error = ${message}
      WHERE token = ${token} AND status = 'pending'`;
  }

  recordReceivedMessageId(token: string, messageId: string): boolean {
    return (
      this.#sql`
        UPDATE da_agent_tasks SET received_message_ids = CASE
          WHEN received_message_ids IS NULL OR received_message_ids = ''
          THEN ${messageId}
          ELSE received_message_ids || ',' || ${messageId}
        END
        WHERE token = ${token} AND status = 'pending'
          AND instr(
            ',' || coalesce(received_message_ids, '') || ',',
            ',' || ${messageId} || ','
          ) = 0
        RETURNING token`.length > 0
    );
  }

  suspendForInput(token: string): boolean {
    return (
      this.#sql`
        UPDATE da_agent_tasks SET status = 'awaiting-input'
        WHERE token = ${token} AND status = 'pending'
        RETURNING token`.length > 0
    );
  }

  resumeFromInput(token: string): string | null {
    const [row] = this.#sql<{ event_id: string }>`
      UPDATE da_agent_tasks SET status = 'pending'
      WHERE token = ${token} AND status = 'awaiting-input'
      RETURNING event_id`;
    return row?.event_id ?? null;
  }

  /** End the task, unless it has already ended. */
  finish(token: string, status: "completed" | "canceled"): boolean {
    return (
      this.#sql`
        UPDATE da_agent_tasks
        SET status = ${status}, completed_at = unixepoch()
        WHERE token = ${token}
          AND status NOT IN (SELECT value FROM json_each(${TERMINAL}))
        RETURNING token`.length > 0
    );
  }

  delete(token: string): void {
    this.#sql`DELETE FROM da_agent_tasks WHERE token = ${token}`;
  }

  deleteForAgent(agentName: string): void {
    this.#sql`DELETE FROM da_agent_tasks WHERE agent_name = ${agentName}`;
  }

  sweep(olderThanSeconds: number): number {
    return this.#sql`
      DELETE FROM da_agent_tasks
      WHERE created_at < unixepoch() - ${olderThanSeconds}
        AND NOT EXISTS (
          SELECT 1 FROM da_hitl_forms f
          WHERE f.token = da_agent_tasks.token AND (
            f.status = 'awaiting'
            OR f.answered_at >= unixepoch() - ${olderThanSeconds}
          )
        )
      RETURNING token`.length;
  }
}

/**
 * Record a pending agent task at dispatch time. Idempotent on the `token` PK so
 * the workflow's `record-task` step can retry (or a duplicate dispatch land)
 * without erroring or clobbering an already-recorded row.
 */
export async function createAgentTask(
  input: CreateAgentTaskInput
): Promise<void> {
  await registry().createAgentTask(input);
}

/**
 * Not-yet-completed tasks triggered by a specific message, looked up by
 * `(channelId, messageId)`. This is the reverse index a stop uses: a stop names
 * only the message it was put on, and one trigger message can fan out to
 * several agents (all sharing that message), so this returns the whole fan-out
 * to cancel together. Includes `awaiting-input` tasks so a stop can still end a
 * run parked on a human prompt.
 */
export async function getPendingAgentTasksByMessage(
  channelId: string,
  messageId: string
): Promise<AgentTaskRow[]> {
  return registry().getPendingAgentTasksByMessage(channelId, messageId);
}

/**
 * The task an agent still has open in a thread, if any: what a later message in
 * that thread joins instead of starting a task beside it.
 *
 * A thread is keyed as dispatch keys an A2A context, by the adapter's
 * `threadKey`, which each task stores. So a task a top-level message started,
 * which replies at channel level, is found by the thread under that message
 * too, with an adapter that keys the two alike. The newest, should two be open: a
 * join it refuses starts another.
 */
export async function getOpenAgentTaskInThread(
  agentName: string,
  channelId: string,
  threadKey: string
): Promise<AgentTaskRow | null> {
  return registry().getOpenAgentTaskInThread(agentName, channelId, threadKey);
}

/** Look up a pending/known task by its validation token (the callback's correlation key). */
export async function getAgentTaskByToken(
  token: string
): Promise<AgentTaskRow | null> {
  return registry().getAgentTaskByToken(token);
}

/**
 * Whether a 🛑 stop has been recorded for this task.
 *
 * Two readers, both needing the same answer at different moments: the dispatch's
 * pre-send guard (never wake an agent that was already stopped), and a *running*
 * local turn, which re-reads this between steps. The cancel workflow runs on its
 * own request and can't reach into a Durable Object mid-turn, so this row is the
 * only path it has to the agent — see the stop condition in `shared/loop`.
 */
export async function isCancelRequested(token: string): Promise<boolean> {
  const row = await getAgentTaskByToken(token);
  return Boolean(row?.cancelRequested);
}

/**
 * Not-yet-completed tasks for a Slack trigger event — the drain check and the
 * reaction backstop read these. Includes `awaiting-input` so a task parked on a
 * human prompt keeps the fan-out from draining early (the 🛑 lingers while any
 * sibling is still working or awaiting an answer).
 */
export async function getPendingAgentTasksByEventId(
  eventId: string
): Promise<AgentTaskRow[]> {
  return registry().getPendingAgentTasksByEventId(eventId);
}

/** A non-terminal task of one event, paired with its agent's leg budget. */
export interface PendingAgentTaskWithDeadline {
  task: AgentTaskRow;
  /** `AgentRow.taskDeadlineSeconds`: always a concrete number, never null. */
  deadlineSeconds: number;
}

/**
 * The same set as {@link getPendingAgentTasksByEventId}, joined to each task's
 * agent so the ReactionWorkflow can enforce one budget per task rather than one
 * budget per event.
 *
 * The join cannot drop a row: a task's agent is a required foreign key, SQLite
 * enforces it in a Durable Object, and `unregisterAgent` deletes the task rows
 * before the agent, so every non-terminal task has an agent row to join to.
 */
export async function getPendingAgentTasksWithDeadlinesByEventId(
  eventId: string
): Promise<PendingAgentTaskWithDeadline[]> {
  return registry().getPendingAgentTasksWithDeadlinesByEventId(eventId);
}

/**
 * Fill in the A2A Task id once the accept response is known, and atomically
 * report whether a stop was requested in the meantime. The row is written before
 * dispatch (with `taskId` null) to close the accept→record race, so this
 * backfills the id afterwards. A task the callback already completed is
 * untouched; one it parked on a question is not over, and without its id no
 * stop and no later message could reach it.
 *
 * Returns `true` iff the task was still open **and** `cancel_requested` was
 * already set — i.e. a 🛑 landed during the send and the caller must now honor it
 * by issuing `tasks/cancel`. This single atomic `UPDATE … RETURNING` pairs with
 * {@link markCancelRequested}: SQLite serializes the two, so whichever commits
 * second observes both the taskId and the intent, and exactly one path cancels.
 */
export async function updateAgentTaskTaskId(
  token: string,
  taskId: string
): Promise<boolean> {
  return registry().updateAgentTaskTaskId(token, taskId);
}

/** Outcome of flagging a stop on a task row. */
export interface MarkCancelResult {
  /** An open row was matched (false = already completed/purged — nothing to do). */
  matched: boolean;
  /** The task's A2A id if the accept already returned it (else null → intent recorded). */
  taskId: string | null;
}

/**
 * Flag that a stop was requested for a task, and atomically report the current
 * `taskId`. A completed/purged task is a no-op (`matched: false`); one parked
 * on a question is still open, and is stopped like any other. Pairs with
 * {@link updateAgentTaskTaskId} as the race handshake (§ the two atomic
 * statements): if this returns a non-null `taskId`, the accept already committed
 * and the caller cancels directly; if null, the intent is now recorded and the
 * dispatch's accept path honors it.
 */
export async function markCancelRequested(
  token: string
): Promise<MarkCancelResult> {
  return registry().markCancelRequested(token);
}

/**
 * Record why a callback was rejected, so the reaction backstop can surface the
 * reason instead of silence. Conditional on `pending` so a completed task is
 * never reopened. `message` must be a gate-controlled string — never remote
 * payload — since it can be posted to Slack verbatim.
 */
export async function recordAgentTaskError(
  token: string,
  message: string
): Promise<void> {
  await registry().recordAgentTaskError(token, message);
}

/**
 * Record that an intermediate update's `messageId` has been received (and its
 * text posted to Slack) for a task, so an at-least-once push retry does not
 * double-post the same progress message. The append-if-absent is a single
 * atomic UPDATE (no app-side read-modify-write, so concurrent callbacks can't
 * race): it only appends when the id is not already present in the
 * comma-delimited `received_message_ids` set. Returns `true` when a row was
 * updated (this update was new → the caller should post it); `false` when the
 * id was already recorded or the task is no longer `pending`. Membership is an
 * exact, literal `instr` substring search over the comma-wrapped set (not
 * `LIKE`, whose `%`/`_` would be interpreted as wildcards in the
 * remote-controlled `messageId`).
 *
 * Commas and whitespace are stripped from `messageId` before use: the comma is
 * the set delimiter (a raw one would corrupt membership tests) and whitespace
 * carries no meaning in an opaque id. The remote id format is not guaranteed,
 * so we sanitize rather than reject.
 */
export async function recordReceivedMessageId(
  token: string,
  messageId: string
): Promise<boolean> {
  return registry().recordReceivedMessageId(
    token,
    messageId.replace(/[\s,]/g, "")
  );
}

/**
 * Park a task while a human-in-the-loop prompt is open: `pending` →
 * `awaiting-input`. Non-terminal, so the fan-out stays undrained (🛑 still
 * cancels), but every `pending`-conditional mutator becomes a safe no-op until
 * {@link resumeFromInput}. Conditional on `pending` so a task the callback
 * already completed (or a duplicate `input-required` push) is untouched.
 */
export async function suspendForInput(token: string): Promise<boolean> {
  return registry().suspendForInput(token);
}

/**
 * Un-park a task after its human answer is sent back onto it: `awaiting-input`
 * → `pending`, so the resumed turn's callbacks (progress + terminal) are honored
 * again. Conditional on `awaiting-input` so an already-resumed/cancelled row is a
 * no-op.
 *
 * Returns the row's `eventId` when it un-parked, so the caller can wake the
 * ReactionWorkflow: this is the start of a fresh processing leg, and the workflow
 * measures legs with its own timer rather than a stored timestamp, so it has to
 * be told. Null means nothing was un-parked and there is nothing to signal.
 */
export async function resumeFromInput(token: string): Promise<string | null> {
  return registry().resumeFromInput(token);
}

/**
 * Mark a task completed. Conditional on it not already being terminal so a
 * duplicate or replayed callback flips exactly one row — the returned count is
 * the caller's idempotency signal (1 = we own this callback; 0 = already
 * handled). Completes from `pending` (the normal terminal callback) or from
 * `awaiting-input` (a task parked on a human prompt that then finished).
 *
 * The terminal guard is what stops a late callback from reopening a task the
 * gate already gave up on: a `canceled` row stays canceled.
 */
export async function completeAgentTask(token: string): Promise<boolean> {
  return registry().finishAgentTask(token, "completed");
}

/**
 * Mark a task canceled — the terminal state for a stop, whoever issued it: a
 * human tapping 🛑, or the gate hitting the agent's own task deadline on a
 * leg that never delivered. The two are indistinguishable to the ledger; the actor is
 * captured in the `[cancel] canceling task` log line instead.
 *
 * Unlike the old behaviour, this is applied on *every* cancel outcome — including
 * an agent that answered `unsupported` and is still running — and before the
 * agent is asked, so it never waits on the party being stopped. Its eventual
 * callback is dropped at the notification boundary rather than posted, since
 * delivery reads the row again just before it posts, so a stopped run stays
 * stopped from the user's point of view.
 *
 * Same conditional and same idempotency contract as {@link completeAgentTask}:
 * cancels from `pending` or from `awaiting-input` (a 🛑 on a parked task), and is
 * a no-op against an already-terminal row.
 */
export async function markAgentTaskCanceled(token: string): Promise<boolean> {
  return registry().finishAgentTask(token, "canceled");
}

/**
 * Delete a task row by its token PK. Used to clean up a row written *before*
 * dispatch when the dispatch does not end in `accepted` (policy rejection or
 * exhausted retries) — no remote callback will ever arrive for it, so it must
 * not linger as a stale `pending` row for the reaction backstop to scan.
 */
export async function deleteAgentTask(token: string): Promise<void> {
  await registry().deleteAgentTask(token);
}

/**
 * Delete rows older than `olderThanSeconds` (default: the gate's
 * `taskRetentionSeconds`, see `GateOptions`). Called by the nightly maintenance workflow to
 * keep the table from growing unbounded. The local-agent equivalent is
 * `DurableTaskStore.sweep`, on the same retention.
 *
 * A row's age is counted from when the task started, and a prompt's deadline
 * from when the prompt was shown, so a long task can outlive the retention
 * with a prompt still open. Such a row is kept: while a prompt of the task
 * awaits its answer, and for one more retention after a prompt was answered,
 * because the agent's callbacks for that answer are matched to this row.
 */
export async function sweepStaleAgentTasks(
  olderThanSeconds = gateOptions().taskRetentionSeconds
): Promise<number> {
  return registry().sweepAgentTasks(olderThanSeconds);
}
