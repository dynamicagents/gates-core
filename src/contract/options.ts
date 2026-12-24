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
 * What the deployment decides: its public address, its admin channel, its timing policy, and the
 * context scope an agent gets by default. Every field is required and core holds
 * no default, so the deploying gate is the one place each value is written and
 * the adapter reads the same value core does (through `gateOptions()`). A
 * prompt's visible expiry and the parked leg of a task then cannot drift apart.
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
   * and sends the agent a timeout.
   */
  hitlTtlSeconds: number;
  /**
   * The processing budget written to an agent registered without one: how long
   * one leg of a task may run before the gate cancels it.
   */
  defaultTaskDeadlineSeconds: number;
  /**
   * How long a finished task's correlation row is kept. Must exceed
   * `hitlTtlSeconds`: a prompt parked for its full TTL still has to find its
   * row when it is answered or expires.
   */
  taskRetentionSeconds: number;
  /**
   * The context scope written to an agent registered without one: which of
   * its messages share one session (see {@link CONTEXT_SCOPES}). Like the
   * deadline, the column has no database default, so this is the one place it
   * is written.
   */
  defaultContextScope: ContextScope;
}
