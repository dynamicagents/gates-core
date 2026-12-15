import type { ContextScope } from "../storage/schema.js";

/**
 * The deployment's timing policy, and the context scope an agent gets by
 * default. Every field is required and core holds no default, so the deploying
 * gate is the one place each value is written and the channel plugin reads the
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
   * its messages share one session (see `CONTEXT_SCOPES` in
   * `src/storage/schema.ts`). Like the deadline, the column has no database
   * default, so this is the one place it is written.
   */
  defaultContextScope: ContextScope;
}
