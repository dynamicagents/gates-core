import type { BuiltinAgent } from "../../src/contract/builtins.js";

export const ADMIN_AGENT: BuiltinAgent = {
  name: "admin",
  displayName: "Agents Admin"
};

export const ONBOARDING_AGENT: BuiltinAgent = {
  name: "onboarding",
  displayName: "Onboarding Agent"
};

/** The built-ins of a gate that also hosts a DM agent. */
export const BUILTIN_AGENTS = [ADMIN_AGENT, ONBOARDING_AGENT] as const;
