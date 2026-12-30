/**
 * Which messages share one session with an agent, set per agent in
 * `AgentRow.contextScope`. The agent keeps one session, its message history and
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
 * What the deployment decides: its public address and its admin channel, which
 * nobody else can know, and its timing policy and the context scope an agent gets
 * by default, which it states only to change. What each of those is when left out
 * is {@link GATE_OPTION_DEFAULTS}.
 *
 * This is what a gate writes. What core and an adapter read is
 * `Required<GateOptions>`, filled in as the gate is installed.
 */
export interface GateOptions {
  /**
   * The gate's own address on the internet, as `https://host` with nothing after
   * it. It is the issuer of every token core mints, the host of the keys agents
   * verify them with, and where agents report back to.
   *
   * Configured rather than read from a request, so nobody who reaches the gate
   * can say what it is. Agents trust the gate by it, so changing it is a move:
   * they have to be told the new one.
   */
  publicOrigin: string;
  /**
   * The id of the one admin channel, as the platform spells its ids.
   * Whoever can post there administers the gate (see `isAdminChannel` in
   * `src/storage/configs.ts`).
   *
   * Configured, and by id, because a channel's name can change, be taken by
   * another channel, or not exist. So the channel exists before the gate is
   * first deployed, and moving the admin takes a deploy.
   */
  adminChannelId: string;
  /**
   * How long a human-in-the-loop prompt stays open before the gate expires it
   * and sends the agent a timeout. Left out, 7 days, so an approval is not dropped
   * over a weekend.
   */
  hitlTtlSeconds?: number;
  /**
   * The processing budget written to an agent registered without one: how long
   * one leg of a task may run before the gate cancels it. Left out, 1 hour.
   */
  defaultTaskDeadlineSeconds?: number;
  /**
   * How long a task's correlation row is kept, counted from when the task
   * started. One still under way is kept until it is over. Left out, 30 days.
   *
   * Must exceed `hitlTtlSeconds`: a prompt parked for its full TTL still has to
   * find its row when it is answered or expires. So a gate whose prompts stay open
   * for 30 days or more states this too.
   */
  taskRetentionSeconds?: number;
  /**
   * The context scope written to an agent registered without one, and to a
   * built-in that declares none: which of its messages share one session (see
   * {@link CONTEXT_SCOPES}). Left out, `channel`. Like the deadline, the column has
   * no database default.
   */
  defaultContextScope?: ContextScope;
}

/**
 * What a gate runs on for each option it leaves out.
 *
 * Changing one changes every deployed gate that never stated it, at its next
 * update, and no build says so. So it is a minor, never a patch.
 */
export const GATE_OPTION_DEFAULTS = {
  hitlTtlSeconds: 7 * 24 * 60 * 60,
  defaultTaskDeadlineSeconds: 60 * 60,
  taskRetentionSeconds: 30 * 24 * 60 * 60,
  defaultContextScope: "channel"
} as const satisfies Required<
  Omit<GateOptions, "publicOrigin" | "adminChannelId">
>;
