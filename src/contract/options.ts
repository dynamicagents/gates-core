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
 * The deployment's timing policy, and the context scope an agent gets by
 * default. Every field is required and core holds no default, so the deploying
 * gate is the one place each value is written and the channel reads the
 * same value core does (through `gateOptions()`). A prompt's visible expiry and
 * the parked leg of a task then cannot drift apart.
 */
export interface GateOptions {
  /**
   * How long a human-in-the-loop prompt stays open before the maintenance sweep
   * expires it and sends the agent a timeout.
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
