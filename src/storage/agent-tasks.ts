import type { MessageRef } from "../contract/conversation.js";
import { gateOptions } from "../worker/install.js";
import { registry } from "./stub.js";
import { applySteps, sqlOf, type Sql, type TableStep } from "./tables.js";

/**
 * What {@link AgentTaskRow.startedBy} holds when no person started the task: the
 * gate itself fed the turn in. A feed turn for an edited or deleted message
 * carries the *authored* message's user rather than the actor's, so there is no
 * one on it who asked for the work.
 *
 * It is not shaped like a platform's user id, which is what makes it safe in a
 * column read for a mention: an adapter mentions a value of that shape only.
 */
export const STARTED_BY_PROCESS = "process";

/**
 * One task an agent has: the correlation store for async A2A push notifications.
 * A dispatch does not block for the reply. It sends a per-dispatch validation
 * `token` in the A2A `pushNotificationConfig`, the agent returns a Task
 * immediately, and later POSTs Tasks back to `/a2a/notifications`: one or more
 * intermediate progress updates (non-terminal `state`) followed by a terminal
 * Task. This row is how the callback recovers where to post (channel/thread).
 * How the agent is rendered is resolved at delivery time via
 * `agentRenderIdentity`, never carried over from dispatch.
 *
 * The row stays `pending` across intermediate updates and is marked `completed`
 * only by the terminal callback. The registry's alarm stops one that runs past
 * its deadline, and sweeps old ones.
 *
 * Its shape is frozen: the CancelWorkflow takes these rows as params and caches
 * them as step outputs, and replays both under later code.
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
   * (`ConversationRef.threadKey`): what a later message is matched against first
   * to join this task instead of starting one beside it. Stored, not rebuilt from
   * the two fields above, because only the adapter knows how it keys a thread:
   * the reply thread, or else the message, is one adapter's answer, not every
   * adapter's.
   */
  threadKey: string;
  /** The platform's event id of the trigger message, for the logs. */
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
   * A task nobody started says so with {@link STARTED_BY_PROCESS} rather than a
   * null, and the column has no default: a write path that forgot who started the
   * task fails instead of quietly storing nobody.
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
   * Last gate-controlled reason a callback was rejected (auth/malformed), which
   * the thread is told once its sender has had time to retry. Never holds
   * remote payload.
   */
  lastError: string | null;
  /**
   * How long one leg of the task may run, in seconds: its agent's
   * `taskDeadlineSeconds` as that read when the task was recorded. Changing an
   * agent's deadline times its next tasks.
   */
  deadlineSeconds: number;
  /**
   * Unix seconds at which the gate stops the task; null while it is parked, and
   * once it is over. A task the deadline itself ended keeps it until its stop has
   * been handed to a CancelWorkflow.
   */
  expiresAt: number | null;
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
      agent_name TEXT NOT NULL REFERENCES da_agents (name) ON DELETE CASCADE,
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      reply_thread_id TEXT,
      thread_key TEXT NOT NULL,
      event_id TEXT NOT NULL,
      started_by TEXT NOT NULL,
      context_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      last_error TEXT,
      error_due_at INTEGER,
      deadline_seconds INTEGER NOT NULL,
      expires_at INTEGER,
      budget_left INTEGER,
      received_message_ids TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      completed_at INTEGER
    )`;
    sql`CREATE INDEX da_agent_tasks_created_at ON da_agent_tasks (created_at)`;
    // A message's open tasks: what a stop on it ends, and whether any is left.
    sql`CREATE INDEX da_agent_tasks_message
      ON da_agent_tasks (channel_id, message_id)`;
    // What the registry's alarm is set for: the earliest of each.
    sql`CREATE INDEX da_agent_tasks_expires_at ON da_agent_tasks (expires_at)
      WHERE expires_at IS NOT NULL`;
    sql`CREATE INDEX da_agent_tasks_error_due_at ON da_agent_tasks (error_due_at)
      WHERE error_due_at IS NOT NULL`;
    // Join lookup: the task an agent still has open in a thread.
    sql`CREATE INDEX da_agent_tasks_thread
      ON da_agent_tasks (agent_name, channel_id, thread_key)`;
  },
  (sql) => {
    sql`CREATE TABLE da_task_update_deliveries (
      token TEXT NOT NULL REFERENCES da_agent_tasks (token) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      lease_id TEXT,
      lease_until INTEGER,
      PRIMARY KEY (token, message_id)
    ) WITHOUT ROWID`;
  },
  (sql) => {
    // Join lookup: the task an agent is at work on in a session.
    sql`CREATE INDEX da_agent_tasks_session
      ON da_agent_tasks (agent_name, channel_id, context_id)
      WHERE status = 'pending'`;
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
 * How long after a task's first rejected callback its thread is told. An agent
 * that retries its push on Cloudflare's default Workflow policy has sent its
 * last by 10+20+40+80+160 = 310 seconds.
 */
const DELIVERY_RETRY_GRACE_SECONDS = 6 * 60;

/** Give an interrupted post a chance to finish before attempting it again. */
const UPDATE_DELIVERY_LEASE_SECONDS = 60;

/**
 * Whether a task is over. The notification boundaries ask this before routing a
 * callback: a reply that arrives after the task was delivered, stopped, or timed
 * out is dropped rather than posted.
 */
export function isTerminalTaskStatus(status: AgentTaskRow["status"]): boolean {
  return TERMINAL_TASK_STATUSES.includes(status);
}

/** What a task is recorded with. The rest of its row is the gate's to fill in. */
export type CreateAgentTaskInput = Omit<
  AgentTaskRow,
  | "status"
  | "lastError"
  | "deadlineSeconds"
  | "expiresAt"
  | "receivedMessageIds"
  | "createdAt"
  | "completedAt"
>;

/** Where a message would have its task: what decides which open one it joins. */
export type TaskPlace = Pick<
  CreateAgentTaskInput,
  "agentName" | "channelId" | "threadKey" | "replyThreadId" | "contextId"
>;

/** A row as `SELECT *` reads it, with the columns only this table's statements use. */
type StoredAgentTask = AgentTaskRow & {
  errorDueAt: number | null;
  budgetLeft: number | null;
};

function toAgentTaskRow({
  errorDueAt: _errorDueAt,
  budgetLeft: _budgetLeft,
  ...row
}: StoredAgentTask): AgentTaskRow {
  return row;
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
        thread_key, event_id, started_by, context_id, deadline_seconds,
        expires_at
      ) SELECT
        ${task.token}, ${task.taskId}, name, ${task.channelId},
        ${task.messageId}, ${task.replyThreadId}, ${task.threadKey},
        ${task.eventId}, ${task.startedBy}, ${task.contextId},
        task_deadline_seconds, unixepoch() + task_deadline_seconds
      FROM da_agents WHERE name = ${task.agentName}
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

  /**
   * The task an agent is at work on in the session a message would go to, with
   * its replies going where the message's would.
   *
   * Working, so not one parked on a person: its session is idle, and a message
   * that is no reply to it is new work.
   */
  #workingInSession({
    agentName,
    channelId,
    replyThreadId,
    contextId
  }: TaskPlace): AgentTaskRow | null {
    const [row] = this.#sql<StoredAgentTask>`
      SELECT * FROM da_agent_tasks
      WHERE agent_name = ${agentName} AND channel_id = ${channelId}
        AND context_id = ${contextId}
        AND reply_thread_id IS ${replyThreadId}
        AND status = 'pending'
      ORDER BY created_at DESC
      LIMIT 1`;
    return row ? toAgentTaskRow(row) : null;
  }

  /** The open task a message joins, or null for one that starts its own. */
  toJoin(place: TaskPlace): AgentTaskRow | null {
    return (
      this.openInThread(place.agentName, place.channelId, place.threadKey) ??
      this.#workingInSession(place)
    );
  }

  byToken(token: string): AgentTaskRow | null {
    const [row] = this.#sql<StoredAgentTask>`
      SELECT * FROM da_agent_tasks WHERE token = ${token}`;
    return row ? toAgentTaskRow(row) : null;
  }

  /**
   * End the tasks past their deadline. Returns every one whose stop is yet to be
   * handed over, those of an earlier call included.
   */
  expire(): AgentTaskRow[] {
    this.#sql`
      UPDATE da_agent_tasks SET
        status = 'canceled', completed_at = unixepoch(), error_due_at = NULL
      WHERE status = 'pending' AND expires_at <= unixepoch()`;
    return this.#sql<StoredAgentTask>`
      SELECT * FROM da_agent_tasks
      WHERE status = 'canceled' AND expires_at IS NOT NULL`.map(toAgentTaskRow);
  }

  expiryHandled(token: string): void {
    this.#sql`
      UPDATE da_agent_tasks SET expires_at = NULL
      WHERE token = ${token} AND status = 'canceled'`;
  }

  /** When the alarm next has a task to look at, in unix seconds. */
  nextDue(): number | null {
    const [row] = this.#sql<{ due: number | null }>`
      SELECT min(due) AS due FROM (
        SELECT min(expires_at) AS due FROM da_agent_tasks
          WHERE expires_at IS NOT NULL
        UNION ALL
        SELECT min(error_due_at) FROM da_agent_tasks
          WHERE error_due_at IS NOT NULL
      )`;
    return row?.due ?? null;
  }

  setTaskId(token: string, taskId: string): boolean {
    const [row] = this.#sql<{ status: AgentTaskRow["status"] }>`
      UPDATE da_agent_tasks SET task_id = ${taskId}
      WHERE token = ${token} AND status <> 'completed'
      RETURNING status`;
    return row?.status === "canceled";
  }

  recordError(token: string, message: string): void {
    this.#sql`
      UPDATE da_agent_tasks SET
        error_due_at = CASE WHEN last_error IS NULL
          THEN unixepoch() + ${DELIVERY_RETRY_GRACE_SECONDS}
          ELSE error_due_at END,
        last_error = ${message}
      WHERE token = ${token} AND status = 'pending'`;
  }

  /** Open tasks whose rejected callback was never made good. */
  rejected(): AgentTaskRow[] {
    return this.#sql<StoredAgentTask>`
      SELECT * FROM da_agent_tasks WHERE error_due_at <= unixepoch()`.map(
      toAgentTaskRow
    );
  }

  rejectionReported(token: string): void {
    this.#sql`
      UPDATE da_agent_tasks SET error_due_at = NULL WHERE token = ${token}`;
  }

  /**
   * A callback that got through makes good the ones rejected before it, so what
   * the thread was yet to be told of them is dropped. Not the error itself once
   * it has been told: a task tells of one only.
   */
  recordReceivedMessageId(
    token: string,
    messageId: string,
    park = false
  ): boolean {
    return (
      this.#sql`
        UPDATE da_agent_tasks SET
          received_message_ids = CASE
            WHEN received_message_ids IS NULL OR received_message_ids = ''
            THEN ${messageId}
            ELSE received_message_ids || ',' || ${messageId}
          END,
          last_error = CASE WHEN error_due_at IS NULL THEN last_error END,
          error_due_at = NULL,
          status = CASE WHEN ${Number(park)} THEN 'awaiting-input' ELSE status END,
          budget_left = CASE WHEN ${Number(park)}
            THEN max(0, expires_at - unixepoch()) ELSE budget_left END,
          expires_at = CASE WHEN ${Number(park)} THEN NULL ELSE expires_at END
        WHERE token = ${token} AND status = 'pending'
          AND instr(
            ',' || coalesce(received_message_ids, '') || ',',
            ',' || ${messageId} || ','
          ) = 0
        RETURNING token`.length > 0
    );
  }

  /**
   * Claim a prose update to post. Keep a pending delivery until it succeeds,
   * independently of recording the update or parking the task. The registry
   * runs these writes in one transaction.
   */
  claimUpdateDelivery(
    token: string,
    messageId: string,
    park: boolean
  ): string | null {
    if (this.recordReceivedMessageId(token, messageId, park)) {
      this.#sql`
        INSERT INTO da_task_update_deliveries (token, message_id)
        VALUES (${token}, ${messageId})`;
    }
    const [pending] = this.#sql<{ leaseUntil: number | null }>`
      SELECT delivery.lease_until
      FROM da_task_update_deliveries delivery
      JOIN da_agent_tasks task ON task.token = delivery.token
      WHERE delivery.token = ${token} AND delivery.message_id = ${messageId}
        AND task.status NOT IN (SELECT value FROM json_each(${TERMINAL}))`;
    if (!pending) return null;
    if (pending.leaseUntil !== null && pending.leaseUntil > Date.now() / 1000) {
      throw new Error("Another callback is delivering this task update");
    }
    const leaseId = crypto.randomUUID();
    this.#sql`
      UPDATE da_task_update_deliveries
      SET lease_id = ${leaseId}, lease_until = unixepoch() + ${UPDATE_DELIVERY_LEASE_SECONDS}
      WHERE token = ${token} AND message_id = ${messageId}`;
    return leaseId;
  }

  finishUpdateDelivery(
    token: string,
    messageId: string,
    leaseId: string,
    delivered: boolean
  ): void {
    if (delivered) {
      this.#sql`
        DELETE FROM da_task_update_deliveries
        WHERE token = ${token} AND message_id = ${messageId} AND lease_id = ${leaseId}`;
    } else {
      this.#sql`
        UPDATE da_task_update_deliveries SET lease_id = NULL, lease_until = NULL
        WHERE token = ${token} AND message_id = ${messageId} AND lease_id = ${leaseId}`;
    }
  }

  suspendForInput(token: string): boolean {
    return (
      this.#sql`
        UPDATE da_agent_tasks SET
          status = 'awaiting-input',
          budget_left = max(0, expires_at - unixepoch()),
          expires_at = NULL
        WHERE token = ${token} AND status = 'pending'
        RETURNING token`.length > 0
    );
  }

  resumeFromInput(token: string, answered: boolean): boolean {
    const task = this.byToken(token);
    if (!task || isTerminalTaskStatus(task.status)) return false;
    const parked = task.status === "awaiting-input";
    if (parked || answered) {
      this.#sql`
        UPDATE da_agent_tasks SET
          status = 'pending',
          expires_at = unixepoch() +
            CASE WHEN ${answered ? 1 : 0} THEN deadline_seconds ELSE budget_left END,
          budget_left = NULL
        WHERE token = ${token}`;
    }
    return parked;
  }

  finish(token: string, status: "completed" | "canceled"): AgentTaskRow | null {
    const [row] = this.#sql<StoredAgentTask>`
      UPDATE da_agent_tasks SET
        status = ${status}, completed_at = unixepoch(),
        expires_at = NULL, error_due_at = NULL
      WHERE token = ${token}
        AND status NOT IN (SELECT value FROM json_each(${TERMINAL}))
      RETURNING *`;
    return row ? toAgentTaskRow(row) : null;
  }

  sweep(olderThanSeconds: number): number {
    return this.#sql`
      DELETE FROM da_agent_tasks
      WHERE created_at < unixepoch() - ${olderThanSeconds}
        AND expires_at IS NULL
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
 * Record a task before it is sent, and return its row. Idempotent on `token`, so
 * a retried step gets the row it recorded, as that is by then.
 *
 * Returns `null`, and records nothing, for a message stopped since `receivedAt`,
 * which is when it came, in unix milliseconds ({@link stopMessage}), and for an
 * agent unregistered since the message was routed.
 */
export async function createAgentTask(
  input: CreateAgentTaskInput,
  receivedAt = Date.now()
): Promise<AgentTaskRow | null> {
  return registry().createAgentTask(input, receivedAt);
}

/**
 * The task a message is for, which the row's token names: one its agent already
 * has, or else a new one, as {@link createAgentTask}. In one call, so of two
 * messages that arrive together one starts the task and the other finds it.
 *
 * One its agent already has is, first, the task open in the message's thread.
 * Failing that, it is the one the agent is at work on in the session the message
 * would go to (the same `contextId`), if it replies where the message's own
 * would. An agent runs what a busy session is sent as one, so a second task
 * would answer the same again, and show a second thing to stop.
 */
export async function findOrCreateAgentTask(
  input: CreateAgentTaskInput,
  receivedAt: number
): Promise<AgentTaskRow | null> {
  return registry().findOrCreateAgentTask(input, receivedAt);
}

/**
 * Stop a message and end its open tasks atomically. The returned rows describe
 * the tasks to cancel upstream. A replay of the same Workflow instance takes
 * the same rows, even if a newer turn has since arrived on that message.
 */
export async function stopMessage(
  message: MessageRef,
  instanceId?: string
): Promise<AgentTaskRow[]> {
  return registry().stopMessage(message, instanceId);
}

/** Whether a message has been stopped since it came, in unix milliseconds. */
export async function isMessageStopped(
  message: MessageRef,
  receivedAt: number
): Promise<boolean> {
  return registry().isMessageStopped(message, receivedAt);
}

/**
 * Not-yet-completed tasks triggered by a specific message, looked up by
 * `(channelId, messageId)`. One message can fan out to several agents, so this
 * returns the whole fan-out. Includes `awaiting-input` tasks: a run parked on a
 * human prompt is still open, and a stop can still end it.
 */
export async function getPendingAgentTasksByMessage(
  channelId: string,
  messageId: string
): Promise<AgentTaskRow[]> {
  return registry().getPendingAgentTasksByMessage(channelId, messageId);
}

/**
 * The task an agent still has open in a thread, if any: what a later message in
 * that thread joins instead of starting a task beside it, parked or working.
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

/**
 * Whether a message starts a task in any of these places, one for each agent it
 * wakes, rather than joining one in all of them ({@link findOrCreateAgentTask}).
 */
export async function startsAnyTask(
  places: readonly TaskPlace[]
): Promise<boolean> {
  return registry().startsAnyTask(places);
}

/** Look up a pending/known task by its validation token (the callback's correlation key). */
export async function getAgentTaskByToken(
  token: string
): Promise<AgentTaskRow | null> {
  return registry().getAgentTaskByToken(token);
}

/**
 * End every working task past its deadline: it is `canceled` from this statement
 * on, so no answer races it. Returns those whose stop is still to be carried out
 * (the agent asked, the thread told), each until {@link expiryHandled}.
 */
export async function expireAgentTasks(): Promise<AgentTaskRow[]> {
  return registry().expireAgentTasks();
}

/** The stop of a task its deadline ended has been handed over. */
export async function expiryHandled(token: string): Promise<void> {
  await registry().expiryHandled(token);
}

/**
 * Fill in the A2A Task id once the accept response is known, and report whether
 * the task was stopped before it had one. The row is written before dispatch
 * (with `taskId` null), so a callback never outruns it.
 *
 * Pairs with {@link markAgentTaskCanceled}, which returns the row's `taskId`: the
 * two statements are serialized, so whichever comes second sees what the first
 * wrote, and it is the one that asks the agent to stop.
 */
export async function updateAgentTaskTaskId(
  token: string,
  taskId: string
): Promise<boolean> {
  return registry().updateAgentTaskTaskId(token, taskId);
}

/**
 * Record why a callback was rejected, so the thread can be told the reason
 * instead of nothing ({@link getRejectedAgentTasks}). Conditional on `pending`
 * so a completed task is never reopened. `message` must be a gate-controlled
 * string — never remote payload — since it is posted verbatim.
 */
export async function recordAgentTaskError(
  token: string,
  message: string
): Promise<void> {
  await registry().recordAgentTaskError(token, message);
}

/**
 * Record that an intermediate update's `messageId` has been received for a task,
 * parking the task if requested. The append-if-absent is a single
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
  messageId: string,
  park = false
): Promise<boolean> {
  return registry().recordReceivedMessageId(token, updateKey(messageId), park);
}

export async function claimTaskUpdateDelivery(
  token: string,
  messageId: string,
  park: boolean
): Promise<string | null> {
  return registry().claimTaskUpdateDelivery(token, updateKey(messageId), park);
}

export async function finishTaskUpdateDelivery(
  token: string,
  messageId: string,
  leaseId: string,
  delivered: boolean
): Promise<void> {
  await registry().finishTaskUpdateDelivery(
    token,
    updateKey(messageId),
    leaseId,
    delivered
  );
}

function updateKey(messageId: string): string {
  return messageId.replace(/[\s,]/g, "");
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
 * Wake a task before something is sent onto it, so the turn's first callbacks
 * find it working: a joined message, on the budget it had left, or a person's
 * answer (`answered`), which starts a fresh leg, parked or not. Returns whether
 * it was parked, so a send the task does not take can park it again.
 */
export async function resumeFromInput(
  token: string,
  answered = false
): Promise<boolean> {
  return registry().resumeFromInput(token, answered);
}

/**
 * The tasks whose rejected callback has had its retries, and none that got
 * through since, to say so in their threads. Each is returned until
 * {@link rejectionReported}, and never again after it, however many callbacks it
 * goes on to have rejected.
 */
export async function getRejectedAgentTasks(): Promise<AgentTaskRow[]> {
  return registry().getRejectedAgentTasks();
}

/** The task's thread has been told of its rejected callback. */
export async function rejectionReported(token: string): Promise<void> {
  await registry().rejectionReported(token);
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
  return (await registry().finishAgentTask(token, "completed")) !== null;
}

/**
 * Mark a task canceled: the terminal state for a stop, whoever issued it. A
 * person's stop writes it here, a deadline in {@link expireAgentTasks}. The two
 * are indistinguishable to the ledger; the actor is captured in the
 * `[cancel] canceling task` log line instead.
 *
 * Written before the agent is asked, so a stop never waits on the party being
 * stopped, and whatever it answers. A task with no `taskId` yet ends the same
 * way: its dispatch finds it over, and asks the agent once the accept names it.
 *
 * Returns the row it ended, or `null` when the task was already over.
 */
export async function markAgentTaskCanceled(
  token: string
): Promise<AgentTaskRow | null> {
  return registry().finishAgentTask(token, "canceled");
}

/**
 * Delete the tasks older than `olderThanSeconds` (default: the gate's
 * `taskRetentionSeconds`, see `GateOptions`) with their prompts, and the working
 * messages and stops as old, so no table grows unbounded. The local-agent
 * equivalent is `DurableTaskStore.sweep`, on the same retention.
 *
 * A row's age is counted from when the task started, and a task can outlive the
 * retention: its agent's deadline may be longer, and a prompt's time starts when
 * the prompt is shown. The agent's callbacks are matched to this row, so it is
 * kept while the task works (its deadline is still set), while a prompt of it
 * awaits its answer, and for one more retention after a prompt was answered.
 */
export async function sweepStaleAgentTasks(
  olderThanSeconds = gateOptions().taskRetentionSeconds
): Promise<number> {
  return registry().sweepAgentTasks(olderThanSeconds);
}
