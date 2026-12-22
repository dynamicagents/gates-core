import type { BuiltinAgent } from "../../src/contract/channel.js";

/** The built-ins the Slack gate declares, for a spec's channel to declare too. */
export const BUILTIN_AGENTS: readonly BuiltinAgent[] = [
  {
    name: "admin",
    displayName: "Agents Admin",
    notifyOn: "channel_messages"
  },
  { name: "onboarding", displayName: "Onboarding Agent", notifyOn: "mention" }
];
