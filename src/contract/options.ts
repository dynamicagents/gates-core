/**
 * The deployment's timing policy. Every field is required and core holds no
 * default, so the deploying gatekeeper is the one place each number is written
 * and the channel plugin reads the same value core does (through
 * `gateOptions()`). A prompt's visible expiry and the parked leg of a task then
 * cannot drift apart.
 */
export interface GateOptions {
  /**
   * How long a human-in-the-loop prompt stays open before the maintenance sweep
   * expires it and sends the agent a timeout.
   */
  hitlTtlSeconds: number;
  /**
   * The processing budget written to an agent registered without one: how long
   * one leg of a task may run before the gatekeeper cancels it.
   */
  defaultTaskDeadlineSeconds: number;
  /**
   * How long a finished task's correlation row is kept. Must exceed
   * `hitlTtlSeconds`: a prompt parked for its full TTL still has to find its
   * row when it is answered or expires.
   */
  taskRetentionSeconds: number;
}
