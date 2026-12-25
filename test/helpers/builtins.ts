import type { BuiltinAgent } from "../../src/contract/builtins.js";

/** The built-ins the Slack gate declares, for a spec's adapter to declare too. */
export const BUILTIN_AGENTS: readonly BuiltinAgent[] = [
  { name: "admin", displayName: "Agents Admin" },
  { name: "onboarding", displayName: "Onboarding Agent" }
];
