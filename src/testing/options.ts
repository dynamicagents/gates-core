import { GATE_OPTION_DEFAULTS, type GateOptions } from "../contract/options.js";

/**
 * Options to install a spec's gate with: an address and an admin channel of the
 * specs' own, and core's defaults, spelled out for a spec to read.
 */
export const TEST_GATE_OPTIONS: Required<GateOptions> = {
  publicOrigin: "https://gate.test",
  adminChannelId: "C_ADMIN",
  ...GATE_OPTION_DEFAULTS
};
