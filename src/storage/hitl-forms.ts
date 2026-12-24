import type { HitlAnswer, HitlRequestData } from "@dynamicagents/g2a-protocol";
import { registry } from "./stub.js";
import { applySteps, sqlOf, type Sql, type TableStep } from "./tables.js";

const ONE_MONTH_SECONDS = 30 * 24 * 60 * 60;

/** One person's way through a paged form: the page they are on, and their answers so far. */
export interface HitlDraft {
  page: number;
  answers: Record<string, HitlAnswer>;
}

/**
 * A human-in-the-loop (HITL) prompt: one row per form an agent raised by
 * transitioning its task to `input-required`. This is the correlation store
 * between a prompt in the channel and the paused A2A task: when a person
 * answers, the adapter looks the row up by `requestId`, records the answers
 * atomically (first answer wins), and resumes the task on the same `token` (so
 * continued callbacks land on the paired task row).
 *
 * Lifecycle: `awaiting` → `answered` (a person decided) | `expired` (its
 * deadline passed) | `canceled` (the task ended first: a 🛑 while parked, or the
 * agent's own final status).
 */
export interface HitlFormRow {
  /**
   * The agent-chosen unique id of this prompt, carried in the platform's controls
   * and echoed back on the interaction. {@link createHitlForm} is idempotent on
   * it so an at-least-once push redelivery does not double-post the prompt.
   */
  requestId: string;
  /**
   * The paired task's correlation token (= A2A push token). Resume reuses it so
   * the continued task's callbacks land on the same task row.
   */
  token: string;
  /** The A2A Task id being paused (captured from the delivered Task). */
  taskId: string | null;
  /**
   * The A2A `contextId` of the paused task: an A2A task continues only with the
   * same taskId and contextId.
   */
  contextId: string;
  agentName: string;
  channelId: string;
  /** Thread the prompt was posted into; null = channel top-level. */
  replyThreadId: string | null;
  /**
   * The platform's id of the posted prompt, which is what the adapter is handed
   * to change it to an answered / expired / canceled state. Null until the
   * adapter was asked; `""` once it was asked and posted nothing it could change
   * later, so a redelivery does not ask it again.
   */
  promptMessageId: string | null;
  /**
   * Unix seconds at which a delivery last took on asking the adapter. While
   * `promptMessageId` is null it tells a delivery still asking (a recent claim)
   * from one that died before it recorded anything (a lapsed one), so only the
   * second is taken over. Null once a delivery gave its claim up, and on a row
   * from before claims were recorded.
   */
  promptClaimedAt: number | null;
  /**
   * The form as received, sanitized: what every rendering is built from, and
   * what an answer's question and option ids are read back against.
   */
  requestJson: HitlRequestData;
  status: "awaiting" | "answered" | "expired" | "canceled";
  /** The platform's user id of whoever answered (anyone in the thread may). */
  answeredBy: string | null;
  /** One answer per question id, as sent to the agent. */
  answersJson: Record<string, HitlAnswer> | null;
  /**
   * A form paged across modals: what each person has entered so far, keyed by
   * the platform's user id (escaped: see {@link draftKey}), kept between its
   * pages until they send it.
   */
  draftsJson: Record<string, HitlDraft> | null;
  createdAt: number;
  /** Unix-seconds expiry. The registry's alarm expires an `awaiting` row at it. */
  deadlineAt: number;
  answeredAt: number | null;
}

const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE da_hitl_forms (
      request_id TEXT PRIMARY KEY NOT NULL,
      token TEXT NOT NULL,
      task_id TEXT,
      context_id TEXT NOT NULL,
      agent_name TEXT NOT NULL REFERENCES da_agents (name),
      channel_id TEXT NOT NULL,
      reply_thread_id TEXT,
      prompt_message_id TEXT,
      prompt_claimed_at INTEGER,
      request_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'awaiting',
      answered_by TEXT,
      answers_json TEXT,
      drafts_json TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      deadline_at INTEGER NOT NULL,
      answered_at INTEGER
    )`;
    // Close by task: a stop, or a final status, closes a task's open prompts.
    sql`CREATE INDEX da_hitl_forms_token ON da_hitl_forms (token)`;
    // Expiry sweep: open prompts by deadline.
    sql`CREATE INDEX da_hitl_forms_deadline
      ON da_hitl_forms (status, deadline_at)`;
    // Retention sweep: rows by age.
    sql`CREATE INDEX da_hitl_forms_created_at ON da_hitl_forms (created_at)`;
  }
];

interface StoredHitlForm {
  request_id: string;
  token: string;
  task_id: string | null;
  context_id: string;
  agent_name: string;
  channel_id: string;
  reply_thread_id: string | null;
  prompt_message_id: string | null;
  prompt_claimed_at: number | null;
  request_json: string;
  status: HitlFormRow["status"];
  answered_by: string | null;
  answers_json: string | null;
  drafts_json: string | null;
  created_at: number;
  deadline_at: number;
  answered_at: number | null;
}

function toHitlFormRow(row: StoredHitlForm): HitlFormRow {
  return {
    requestId: row.request_id,
    token: row.token,
    taskId: row.task_id,
    contextId: row.context_id,
    agentName: row.agent_name,
    channelId: row.channel_id,
    replyThreadId: row.reply_thread_id,
    promptMessageId: row.prompt_message_id,
    promptClaimedAt: row.prompt_claimed_at,
    requestJson: JSON.parse(row.request_json) as HitlRequestData,
    status: row.status,
    answeredBy: row.answered_by,
    answersJson: parseOrNull<Record<string, HitlAnswer>>(row.answers_json),
    draftsJson: parseOrNull<Record<string, HitlDraft>>(row.drafts_json),
    createdAt: row.created_at,
    deadlineAt: row.deadline_at,
    answeredAt: row.answered_at
  };
}

function parseOrNull<T>(json: string | null): T | null {
  return json === null ? null : (JSON.parse(json) as T);
}

/**
 * The prompt table, inside the registry. A guarded write's returned rows are
 * its verdict, as in `AgentTasks` (`src/storage/agent-tasks.ts`).
 */
export class HitlForms {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "da_hitl_forms", STEPS);
    this.#sql = sqlOf(storage);
  }

  create(form: CreateHitlFormInput): boolean {
    return (
      this.#sql`
        INSERT INTO da_hitl_forms (
          request_id, token, task_id, context_id, agent_name, channel_id,
          reply_thread_id, request_json, prompt_claimed_at, deadline_at
        ) VALUES (
          ${form.requestId}, ${form.token}, ${form.taskId}, ${form.contextId},
          ${form.agentName}, ${form.channelId}, ${form.replyThreadId},
          ${JSON.stringify(form.request)}, unixepoch(), ${form.deadlineAt}
        )
        ON CONFLICT DO NOTHING
        RETURNING request_id`.length > 0
    );
  }

  get(requestId: string): HitlFormRow | null {
    const [row] = this.#sql<StoredHitlForm>`
      SELECT * FROM da_hitl_forms WHERE request_id = ${requestId}`;
    return row ? toHitlFormRow(row) : null;
  }

  claimPromptDelivery(requestId: string, leaseSeconds: number): boolean {
    return (
      this.#sql`
        UPDATE da_hitl_forms SET prompt_claimed_at = unixepoch()
        WHERE request_id = ${requestId} AND status = 'awaiting'
          AND prompt_message_id IS NULL
          AND (
            prompt_claimed_at IS NULL
            OR prompt_claimed_at <= unixepoch() - ${leaseSeconds}
          )
        RETURNING request_id`.length > 0
    );
  }

  releasePromptDelivery(requestId: string): void {
    this.#sql`
      UPDATE da_hitl_forms SET prompt_claimed_at = NULL
      WHERE request_id = ${requestId} AND prompt_message_id IS NULL`;
  }

  setPromptMessageId(requestId: string, promptMessageId: string): void {
    this.#sql`
      UPDATE da_hitl_forms SET prompt_message_id = ${promptMessageId}
      WHERE request_id = ${requestId}`;
  }

  saveDraft(requestId: string, userId: string, draft: HitlDraft): boolean {
    return (
      this.#sql`
        UPDATE da_hitl_forms SET drafts_json = json_set(
          coalesce(drafts_json, '{}'),
          ${`$."${draftKey(userId)}"`},
          json(${JSON.stringify(draft)})
        )
        WHERE request_id = ${requestId} AND status = 'awaiting'
        RETURNING request_id`.length > 0
    );
  }

  claimAnswer(
    requestId: string,
    input: ClaimHitlAnswerInput
  ): HitlFormRow | null {
    const [row] = this.#sql<StoredHitlForm>`
      UPDATE da_hitl_forms SET
        status = 'answered',
        answered_by = ${input.answeredBy},
        answers_json = ${JSON.stringify(input.answers)},
        answered_at = unixepoch()
      WHERE request_id = ${requestId} AND status = 'awaiting'
      RETURNING *`;
    return row ? toHitlFormRow(row) : null;
  }

  reopen(requestId: string): boolean {
    return (
      this.#sql`
        UPDATE da_hitl_forms SET
          status = 'awaiting',
          answered_by = NULL,
          answers_json = NULL,
          answered_at = NULL
        WHERE request_id = ${requestId} AND status = 'answered'
          AND token IN (
            SELECT token FROM da_agent_tasks
            WHERE status IN ('pending', 'awaiting-input')
          )
        RETURNING request_id`.length > 0
    );
  }

  cancel(requestId: string): boolean {
    return (
      this.#sql`
        UPDATE da_hitl_forms SET status = 'canceled'
        WHERE request_id = ${requestId} AND status = 'awaiting'
        RETURNING request_id`.length > 0
    );
  }

  cancelByToken(token: string): HitlFormRow[] {
    return this.#sql<StoredHitlForm>`
      UPDATE da_hitl_forms SET status = 'canceled'
      WHERE token = ${token} AND status = 'awaiting'
      RETURNING *`.map(toHitlFormRow);
  }

  expire(now: number): HitlFormRow[] {
    return this.#sql<StoredHitlForm>`
      UPDATE da_hitl_forms SET status = 'expired'
      WHERE status = 'awaiting' AND deadline_at <= ${now}
      RETURNING *`.map(toHitlFormRow);
  }

  /** When the next open prompt passes its TTL, in unix seconds. */
  nextDue(): number | null {
    const [row] = this.#sql<{ due: number | null }>`
      SELECT min(deadline_at) AS due FROM da_hitl_forms
      WHERE status = 'awaiting'`;
    return row?.due ?? null;
  }

  deleteForAgent(agentName: string): void {
    this.#sql`DELETE FROM da_hitl_forms WHERE agent_name = ${agentName}`;
  }

  sweep(olderThanSeconds: number): number {
    return this.#sql`
      DELETE FROM da_hitl_forms
      WHERE created_at < unixepoch() - ${olderThanSeconds}
      RETURNING request_id`.length;
  }
}

/** Everything captured when a HITL prompt is first shown in the channel. */
export interface CreateHitlFormInput {
  requestId: string;
  token: string;
  taskId: string | null;
  contextId: string;
  agentName: string;
  channelId: string;
  replyThreadId: string | null;
  /** The form as received, sanitized. */
  request: HitlRequestData;
  /** Unix-seconds expiry (createdAt + HITL_REQUEST_TTL_SECONDS). */
  deadlineAt: number;
}

/**
 * Record a HITL prompt at render time. Idempotent on the `requestId` PK: an
 * at-least-once push redelivery of the same `input-required` update inserts
 * nothing and returns `false`, so the caller skips re-posting the Slack prompt.
 * Returns `true` only when this call created the row (the caller then posts).
 * Creating the row is also the first claim on asking the adapter
 * (`prompt_claimed_at`), so a delivery overlapping this one does not ask too.
 */
export async function createHitlForm(
  input: CreateHitlFormInput
): Promise<boolean> {
  return registry().createHitlForm(input);
}

/*
 * The rows below are cast because the runtime's stub types rewrite a result, and
 * turn the "at least one option" tuple a `HitlAnswer` holds into a plain array.
 * What arrives is what the registry returned.
 */

/** Look up a HITL prompt by its id (the interaction correlation key). */
export async function getHitlForm(
  requestId: string
): Promise<HitlFormRow | null> {
  return registry().getHitlForm(requestId) as Promise<HitlFormRow | null>;
}

/**
 * Take over asking the adapter for a form no delivery recorded a prompt for.
 * One statement, so of any number of deliveries only one gets `true`. It
 * succeeds only once the claim before it is older than `leaseSeconds`: a newer
 * one belongs to a delivery that may still be asking.
 */
export async function claimHitlPromptDelivery(
  requestId: string,
  leaseSeconds: number
): Promise<boolean> {
  return registry().claimHitlPromptDelivery(requestId, leaseSeconds);
}

/**
 * Give up the claim on asking the adapter, for a delivery whose ask failed: the
 * next delivery takes it over without waiting for it to lapse.
 */
export async function releaseHitlPromptDelivery(
  requestId: string
): Promise<void> {
  await registry().releaseHitlPromptDelivery(requestId);
}

/**
 * Record the id of the posted prompt, so it can be updated later, or `""` when
 * the adapter was asked and posted nothing to change.
 */
export async function setHitlFormPromptMessageId(
  requestId: string,
  promptMessageId: string
): Promise<void> {
  await registry().setHitlFormPromptMessageId(requestId, promptMessageId);
}

/**
 * Keep where `userId` is in a paged form, and what they have entered, until
 * they send it. One statement, so two people paging the same form at once each
 * keep their own. Returns whether the form is still open to keep it on.
 */
export async function saveHitlDraft(
  requestId: string,
  userId: string,
  draft: HitlDraft
): Promise<boolean> {
  return registry().saveHitlDraft(requestId, userId, draft);
}

/** Where `userId` is in a paged form, or `undefined` before they first page it. */
export function hitlDraftOf(
  row: HitlFormRow,
  userId: string
): HitlDraft | undefined {
  const drafts = row.draftsJson;
  const key = draftKey(userId);
  return drafts && Object.hasOwn(drafts, key) ? drafts[key] : undefined;
}

/**
 * The key a person's draft is kept under. A platform's user id has any shape,
 * and the key is spliced into a JSON path, where a `"` would end it. So every
 * character but a letter or a digit is written as `%` and four hex digits, one
 * id to one key; an id of letters and digits, as Slack's are, is its own key.
 */
function draftKey(userId: string): string {
  return userId.replace(
    /[^A-Za-z0-9]/g,
    (c) => `%${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

/** The answers a person supplied in Slack, one per question id. */
export interface ClaimHitlAnswerInput {
  answeredBy: string;
  answers: Record<string, HitlAnswer>;
}

/**
 * Atomically claim a HITL request for an answer. The single conditional
 * `UPDATE … WHERE status='awaiting' RETURNING` makes this first-click-wins: two
 * humans racing on the same prompt (or a Slack retry) yield exactly one non-null
 * result; the loser gets `null` and the caller surfaces "already answered". The
 * full claimed row is returned so the caller can resume the task without a
 * second read.
 */
export async function claimHitlAnswer(
  requestId: string,
  input: ClaimHitlAnswerInput
): Promise<HitlFormRow | null> {
  return registry().claimHitlAnswer(
    requestId,
    input
  ) as Promise<HitlFormRow | null>;
}

/**
 * Undo a claim whose answer never reached the agent, so the question can be
 * answered again. Returns whether the prompt is open again.
 *
 * Only while the task is still open, parked on it or working beside it: a
 * task asks as it works, so a prompt is answered on either. A 🛑 or a final
 * status that lands while the answer is being sent closes the task's prompts,
 * but only the `awaiting` ones (this row was `answered` then, so it was
 * skipped). Re-opening it afterwards would bring back a live prompt on a task
 * that is over, which is exactly what closing prompts on a final status exists
 * to prevent.
 */
export async function reopenHitlForm(requestId: string): Promise<boolean> {
  return registry().reopenHitlForm(requestId);
}

/**
 * Cancel one still-open prompt by its id. For a prompt that was recorded but will
 * never be shown, so it has no Slack message to update. Returns whether it was
 * still `awaiting`.
 */
export async function cancelHitlForm(requestId: string): Promise<boolean> {
  return registry().cancelHitlForm(requestId);
}

/**
 * Cancel every still-open prompt for a task's correlation token, because the task
 * is over: a 🛑 landed while it was parked on input, or the agent reached a final
 * status without the answer. Returns the canceled rows so the caller can update
 * each Slack prompt to a closed state.
 */
export async function cancelHitlFormsByToken(
  token: string
): Promise<HitlFormRow[]> {
  return registry().cancelHitlFormsByToken(token) as Promise<HitlFormRow[]>;
}

/**
 * Expire every `awaiting` prompt whose deadline has passed. Returns the expired
 * rows so the caller can update each prompt and signal a timeout back onto its
 * A2A task.
 */
export async function expireStaleHitlForms(
  now: number
): Promise<HitlFormRow[]> {
  return registry().expireStaleHitlForms(now) as Promise<HitlFormRow[]>;
}

/**
 * Delete rows older than `olderThanSeconds` (default 30 days) regardless of
 * status, keeping the table bounded. In practice `awaiting` rows are resolved
 * long before the cutoff — they expire via {@link expireStaleHitlForms},
 * bounded by the 7-day TTL — so this reaps only already-terminal rows.
 */
export async function sweepStaleHitlForms(
  olderThanSeconds = ONE_MONTH_SECONDS
): Promise<number> {
  return registry().sweepHitlForms(olderThanSeconds);
}
