import type { GateOptions } from "../contract/options.js";

/**
 * Options to install a spec's gate with: an address and an admin channel of the
 * specs' own, and the timing a gate would deploy.
 */
export const TEST_GATE_OPTIONS: GateOptions = {
  publicOrigin: "https://gate.test",
  adminChannelId: "C_ADMIN",
  hitlTtlSeconds: 7 * 24 * 60 * 60,
  defaultTaskDeadlineSeconds: 60 * 60,
  taskRetentionSeconds: 30 * 24 * 60 * 60,
  defaultContextScope: "channel"
};
