import { sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  primaryKey,
  index,
  check
} from "drizzle-orm/sqlite-core";
import type { HitlAnswer, HitlRequestData } from "@dynamicagents/g2a-protocol";

// Unix-seconds timestamp column with a SQLite-side default. Reused across tables.
const timestamp = (name: string) =>
  integer(name)
    .notNull()
    .default(sql`(unixepoch())`);

// `slack_users` and `slack_channels` live in the same database but belong to
// the Slack channel package, which declares them in its own schema module.
// Every table here is one core reads and writes whatever the channel.

/**
 * Which messages share one session with an agent, set per agent in
 * `agents.context_scope`. The agent keeps one session, its message history and
 * work in progress, per A2A `contextId`, and the scope decides what one
 * `contextId` covers. The agent's long-term memory is per identity, shared by
 * all of its sessions, and no scope changes that.
 *
 * - `agent`: one session across every channel the agent is in.
 * - `channel`: one session per channel, shared by every thread in it.
 * - `thread`: one session per thread. A later message in the thread
 *   continues it whether or not a task is still open there.
 *
 * `thread` is the narrowest there is: a session never ends inside a thread.
 * `buildContextId` in `src/dispatch/dispatch.ts` spells each `contextId`.
 */
export const CONTEXT_SCOPES = ["agent", "channel", "thread"] as const;
export type ContextScope = (typeof CONTEXT_SCOPES)[number];

/**
 * Agent registry. Built-in `admin`/`onboarding` rows are seeded by
 * migrations/0001_seed_builtins.sql at deploy time.
 */
export const agents = sqliteTable(
  "agents",
  {
    name: text("name").primaryKey(),
    // Where this agent runs, and nothing else. `local` is one of this Worker's
    // own core tenants, dispatched in-process to its mounted A2A endpoint;
    // `remote` over HTTP at `a2aEndpoint`.
    // *Which* agent it is — including which built-in — is `tenantId`, on both
    // paths. The gate sets this itself; no admin chooses it, which is what
    // keeps a registered agent from claiming to be in-process.
    kind: text("kind", { enum: ["local", "remote"] }).notNull(),
    displayName: text("display_name"),
    // Optional gate-hosted, admin-generated avatar URL (never from the AgentCard).
    iconUrl: text("icon_url"),
    // Always set: custom agents carry a real HTTP endpoint; built-ins use an
    // `http://{name}.local` sentinel, because their endpoint is derived from the
    // gate's own public URL at dispatch. Whether an agent is local is
    // decided by `kind`, not by this value.
    a2aEndpoint: text("a2a_endpoint").notNull(),
    // Which agent at that location. One origin serves many agents over a single
    // A2A endpoint (spec §8.3.2), and the tenant is what picks between them —
    // dispatch sends it on every request and the remote refuses a request
    // without it.
    //
    // Required, and deliberately *without* a default: a default would make it
    // optional at every insert forever and turn `''` into a second sentinel
    // beside `http://{name}.local`. Built-ins carry a real tenant too
    // (`admin`, `onboarding`) rather than an empty one, so the column means the
    // same thing in every row — see `isBuiltin` in dispatch.
    tenantId: text("tenant_id").notNull(),
    // Pinned AgentCard signing identity for custom agents (Trust-On-First-Use).
    // Verified at registration; a later card signed by a different key is
    // rejected. Null for built-ins, whose key is this Worker's own
    // `A2A_SIGNING_KEY` and is pinned by construction.
    cardSigningJku: text("card_signing_jku"),
    cardSigningKid: text("card_signing_kid"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    // When the agent is woken: `mention` = only on a name mention (machine or
    // display name); `channel_messages` = every channel message. Required (no
    // default) so a missing value is rejected, not silently coerced.
    notifyOn: text("notify_on", {
      enum: ["mention", "channel_messages"]
    }).notNull(),
    // How long THIS agent gets to finish one processing leg before the
    // ReactionWorkflow cancels its task and says so in the channel. Required: every
    // row carries a concrete deadline, so nothing downstream has to decide what an
    // absent one means — there is no "no limit".
    //
    // Required and deliberately **without** a default, for the same reason
    // `tenantId` has none: a database default would make the column optional at
    // every insert forever, and it would put a second copy of the number somewhere
    // nobody thinks to change. The one authoritative default is
    // the gate's `defaultTaskDeadlineSeconds` (`GateOptions`), which `registerAgent`
    // passes explicitly on every insert. With nothing to fall back on, a write
    // path that forgets this column fails loudly instead of quietly storing an
    // hour. Rows that predate the column were backfilled once, by 0021's rebuild.
    taskDeadlineSeconds: integer("task_deadline_seconds").notNull(),
    // How far this agent's `contextId` reaches: see {@link CONTEXT_SCOPES}.
    //
    // Required and without a database default, for the reason
    // `task_deadline_seconds` gives above. The one default is the gate's
    // `defaultContextScope` (`GateOptions`), which `registerAgent` passes on
    // every insert. Rows that predate the column were backfilled once, by 0027's
    // rebuild.
    contextScope: text("context_scope", { enum: CONTEXT_SCOPES }).notNull(),
    createdAt: timestamp("created_at"),
    updatedAt: timestamp("updated_at")
  },
  (t) => [
    check("agents_name_lowercase", sql`${t.name} = lower(${t.name})`),
    // "Required" enforced by the database, not by every insert remembering.
    // `NOT NULL` alone would still accept `''`, which is the sentinel this
    // column exists to avoid.
    check("agents_tenant_id_nonempty", sql`${t.tenantId} <> ''`)
  ]
);

/** Channel → agent allowlist. Multiple agents can share a channel; agent names disambiguate. */
export const agentChannels = sqliteTable(
  "agent_channels",
  {
    channelId: text("channel_id").notNull(),
    agentName: text("agent_name")
      .notNull()
      .references(() => agents.name),
    createdAt: timestamp("created_at")
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.agentName] }),
    index("idx_agent_channels_agent").on(t.agentName)
  ]
);

/**
 * What `agent_tasks.started_by` holds when no person started the task. The
 * column is NOT NULL — every row answers "who asked for this?", and these are
 * the two ways the answer is nobody:
 *
 * - {@link STARTED_BY_PROCESS}: the gate itself fed the turn in. A feed
 *   turn for an edited or deleted message carries the *authored* message's user
 *   rather than the actor's, so there is no one on it who asked for the work.
 * - {@link STARTED_BY_UNKNOWN}: nobody was recorded. What migration 0023's
 *   rebuild backfilled the rows written before the column existed with, since
 *   nothing can recover a user id for them after the fact. No live write path
 *   produces it: every insert names a value, so a row reading `unknown` is one
 *   that predates the column.
 *
 * Neither is shaped like a Slack user id (`U…`/`W…`, uppercase), which is what
 * makes them safe to store in a column read for a mention: `requestBlocks` only
 * mentions a value of that shape, so a sentinel can never ping anyone. Keep that
 * true of any value added here.
 */
export const STARTED_BY_PROCESS = "process";
export const STARTED_BY_UNKNOWN = "unknown";

/**
 * Pending agent tasks — the correlation store for async A2A push
 * notifications. When the gate dispatches to a remote (custom) agent it no
 * longer blocks for the reply: it sends a per-dispatch validation `token` in the
 * A2A `pushNotificationConfig`, the remote returns a Task immediately, and later
 * POSTs Tasks back to `/a2a/notifications` — one or more intermediate progress
 * updates (non-terminal `state`) followed by a terminal Task. This row is how the
 * callback recovers where to post (channel/thread) and which 🛑 to clear
 * (`eventId`). Callback rendering identity is resolved from current state at
 * delivery time via `agentRenderIdentity` (the agent row, plus the admin's own
 * overrides), never carried over from dispatch.
 *
 * Keyed by the gate-generated `token` (the value the remote echoes back).
 * The row stays `pending` across intermediate updates and is marked `completed`
 * only by the terminal callback (which then clears the 🛑); rows are swept in the
 * maintenance workflow.
 */
export const agentTasks = sqliteTable(
  "agent_tasks",
  {
    // Gate-generated per-dispatch push-notification validation token (PK) —
    // the value the remote echoes back so we can correlate the callback.
    token: text("token").primaryKey(),
    // Remote-assigned A2A Task id captured from the accept response (null until
    // the accept returns / for observability + callback dedupe).
    taskId: text("task_id"),
    agentName: text("agent_name")
      .notNull()
      .references(() => agents.name),
    channelId: text("channel_id").notNull(),
    // The channel's id of the trigger message (a Slack `ts`, say): the
    // correlation key a stop uses to find this task's fan-out, because a stop
    // names only the message it was put on. NOT NULL: it is the cancel path's
    // only lookup key, so a row without one would be permanently uncancelable.
    messageId: text("message_id").notNull(),
    // Thread to reply into; null = post at channel top-level.
    replyThreadId: text("reply_thread_id"),
    // The conversation the task belongs to, as the channel keyed it
    // (`ConversationRef.threadKey`): what a later message is matched against to
    // join this task instead of starting one beside it. Stored, not rebuilt from
    // the two columns above, because only the channel knows how it keys a
    // conversation: the reply thread, or else the message, is one channel's
    // answer, not every channel's.
    //
    // Required and without a default, as `started_by` is.
    threadKey: text("thread_key").notNull(),
    // Slack event id of the triggering message — used to collect the 🛑 reaction.
    eventId: text("event_id").notNull(),
    // Slack user who started this task: the sender of the message that woke the
    // agent, as the webhook classified it. The one thing it is for is mentioning
    // that person when their agent comes back with a question for a human — an
    // approval to decide or words to answer — so the question reaches whoever
    // asked for the work rather than waiting in a thread nobody is watching (see
    // `requestBlocks` in the Slack channel's HITL rendering).
    //
    // It comes from the signature-verified Slack envelope and from nowhere else,
    // never from the agent's own HITL form — so the line the gate writes in
    // its own voice names somebody the agent did not choose. It is written once,
    // at dispatch, so a task continued by somebody else still mentions the person
    // who started it.
    //
    // NOT NULL: a task nobody started says so with a sentinel
    // (STARTED_BY_PROCESS / STARTED_BY_UNKNOWN) rather than with a null, so every
    // reader gets a string and none has to decide what a missing one means.
    //
    // Required and deliberately **without** a default, for the same reason
    // `agents.task_deadline_seconds` has none: a database default would make the
    // column optional at every insert forever, so a write path that forgot who
    // started the task would quietly store `unknown` instead of failing. Naming
    // nobody is a decision, and the caller makes it — `CreateAgentTaskInput`
    // requires the field. The rows that predate the column were backfilled once,
    // by 0023's rebuild, which is why that value exists in the table at all.
    startedBy: text("started_by").notNull(),
    // The A2A `contextId` this task was started with. It is decided once, when
    // the row is recorded, from the agent's `context_scope` at that moment, and
    // it is what every message onto the task carries: the dispatch and each
    // join. A join reads it here rather than building one, so it stays in its
    // task's context whatever the agent's scope has become since. That has to
    // hold exactly: an agent refuses a message whose `contextId` is not its
    // task's.
    //
    // Required and without a default, as `started_by` is. Rows that predate the
    // column were backfilled once, by 0028's rebuild, with what the gate had
    // sent for them.
    contextId: text("context_id").notNull(),
    // `pending` until a terminal callback posts (or classifies no-reply) and marks
    // it `completed`. `awaiting-input` is the parked state while a human-in-the-loop
    // prompt is open (see `hitl_forms`): the row is non-terminal (so the fan-out
    // stays undrained and 🛑 still cancels) but every `pending`-conditional mutator
    // is a safe no-op until `resumeFromInput` flips it back to `pending`.
    // `canceled` is the other terminal state: a stop was issued and honored to the
    // ledger's satisfaction. One value for both triggers — a human's 🛑 and the
    // gate's own processing-deadline cancel are the same event here; *which*
    // fired is recorded in the `[cancel] canceling task` log line, since the
    // actor is not stored.
    status: text("status", {
      enum: ["pending", "awaiting-input", "completed", "canceled"]
    })
      .notNull()
      .default("pending"),
    // A stop was requested (via the 🛑 reaction) before this task's accept
    // returned its taskId. The dispatch honors it the moment the taskId is known
    // (or skips the send entirely if seen first). 0/1.
    cancelRequested: integer("cancel_requested").notNull().default(0),
    // Last gate-controlled reason a callback was rejected (auth/malformed),
    // captured for the reaction backstop to surface. Never holds remote payload.
    lastError: text("last_error"),
    // Comma-delimited list of intermediate-update `messageId`s already received
    // from the remote, so an at-least-once push retry doesn't double-post it.
    receivedMessageIds: text("received_message_ids"),
    createdAt: timestamp("created_at"),
    completedAt: integer("completed_at")
  },
  (t) => [
    index("idx_agent_tasks_created_at").on(t.createdAt),
    // Reverse lookup for a stop: (channel, trigger message) → pending tasks.
    index("idx_agent_tasks_channel_message_id").on(t.channelId, t.messageId),
    // Drain check: every task leaving the pending set asks "any sibling left for
    // this event?", so this runs N+1 times per fan-out — the table's hottest read.
    index("idx_agent_tasks_event_id").on(t.eventId),
    // Join lookup: the task an agent still has open in a conversation.
    index("idx_agent_tasks_thread").on(t.agentName, t.channelId, t.threadKey)
  ]
);

/**
 * Human-in-the-loop (HITL) prompts — one row per form an agent raised by
 * transitioning its task to `input-required`. This is the correlation store
 * between a Slack prompt and the paused A2A task: when a person answers, the
 * interactivity handler looks the row up by `requestId`, records the answers
 * atomically (first-answer-wins), and resumes the task on the same `token` (so
 * continued callbacks land on the paired `agent_tasks` row).
 *
 * Keyed by the agent-chosen `requestId`. Lifecycle: `awaiting` → `answered`
 * (a person decided) | `expired` (TTL swept) | `canceled` (the task ended first —
 * a 🛑 while parked, or the agent's own final status).
 */
/** One person's way through a paged form: the page they are on, and their answers so far. */
export interface HitlDraft {
  page: number;
  answers: Record<string, HitlAnswer>;
}

export const hitlForms = sqliteTable(
  "hitl_forms",
  {
    // Agent-chosen unique id for this prompt (PK), carried in the Slack controls
    // and echoed back on the interaction. `createHitlForm` is idempotent on it
    // so an at-least-once push redelivery does not double-post the prompt.
    requestId: text("request_id").primaryKey(),
    // The paired agent_tasks correlation token (= A2A push token). Resume reuses
    // it so the continued task's callbacks land on the same agent_tasks row.
    token: text("token").notNull(),
    // A2A Task id being paused (captured from the delivered Task, for the resume).
    taskId: text("task_id"),
    // A2A contextId of the paused task — required to resume on the same thread of
    // conversation (A2A multi-turn continues with the same taskId + contextId).
    contextId: text("context_id").notNull(),
    agentName: text("agent_name")
      .notNull()
      .references(() => agents.name),
    channelId: text("channel_id").notNull(),
    // Thread the prompt was posted into; null = channel top-level.
    replyThreadId: text("reply_thread_id"),
    // The channel's id of the posted prompt, which is what the channel is
    // handed to change it to an answered / expired / canceled state.
    // Null until the channel was asked; `""` once it was asked and posted
    // nothing it could change later, so a redelivery does not ask it again.
    promptMessageId: text("prompt_message_id"),
    // Unix seconds at which a delivery last took on asking the channel. While
    // `prompt_message_id` is null it tells a delivery still asking (a recent
    // claim) from one that died before it recorded anything (a lapsed one),
    // so only the second is taken over. Null on a row from before the column.
    promptClaimedAt: integer("prompt_claimed_at"),
    // The form as received, sanitized: what every rendering is built from, and
    // what an answer's question and option ids are read back against.
    requestJson: text("request_json", { mode: "json" })
      .$type<HitlRequestData>()
      .notNull(),
    status: text("status", {
      enum: ["awaiting", "answered", "expired", "canceled"]
    })
      .notNull()
      .default("awaiting"),
    // Slack user id of whoever answered (anyone in the thread may).
    answeredBy: text("answered_by"),
    // One answer per question id, as sent to the agent.
    answersJson: text("answers_json", { mode: "json" }).$type<
      Record<string, HitlAnswer>
    >(),
    // A form paged across modals: what each person has entered so far, keyed by
    // the channel's user id (escaped: see `draftKey` in hitl-forms), kept
    // between its pages until they send it.
    draftsJson: text("drafts_json", { mode: "json" }).$type<
      Record<string, HitlDraft>
    >(),
    createdAt: timestamp("created_at"),
    // Unix-seconds expiry (createdAt + HITL_REQUEST_TTL_SECONDS). The maintenance
    // sweep expires any `awaiting` row past this.
    deadlineAt: integer("deadline_at").notNull(),
    answeredAt: integer("answered_at")
  },
  (t) => [
    // Cancel/expire-by-task: a 🛑 on the trigger message resolves the whole
    // fan-out's open prompts by their shared token.
    index("idx_hitl_forms_token").on(t.token),
    // Expiry sweep: scan open prompts by deadline.
    index("idx_hitl_forms_status_deadline").on(t.status, t.deadlineAt),
    // Retention sweep: delete resolved rows older than the cutoff by createdAt.
    index("idx_hitl_forms_created_at").on(t.createdAt)
  ]
);

/**
 * The deployment's key/value configuration store — the Slack team anchor, the
 * public URL, the admin channel, the approved agent domains, and the admin
 * agent's own name and avatar. The value column is NOT NULL: absence of a key is
 * represented by no row, not a null.
 *
 * Keyed by `key` alone: there is one deployment, bound to one Slack workspace,
 * so there is one value per key. The name is that Slack workspace's, the only
 * sense of "workspace" left here. Migration 0025 rebuilt the table from the
 * `(workspace_id, key)` it had while the gate partitioned itself into
 * workspaces of its own.
 *
 * System keys (written only by internal code) are exported from
 * `src/storage/configs.ts` under `SystemConfigKeys`; ad-hoc
 * admin/operator keys live alongside them without coupling the schema.
 */
export const workspaceConfigs = sqliteTable("workspace_configs", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  createdAt: timestamp("created_at"),
  updatedAt: timestamp("updated_at")
});
