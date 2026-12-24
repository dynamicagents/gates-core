import type { BuiltinAgent } from "../../src/contract/adapter.js";

/** The built-ins the Slack gate declares, for a spec's adapter to declare too. */
export const BUILTIN_AGENTS: readonly BuiltinAgent[] = [
  {
    name: "admin",
    displayName: "Agents Admin",
    notifyOn: "channel_messages"
  },
  { name: "onboarding", displayName: "Onboarding Agent", notifyOn: "mention" }
];
