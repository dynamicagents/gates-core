/**
 * `@dynamicagents/gates-core/agents`: what a gate's built-in agents call. Registering
 * a remote agent (`verifyAgent`, then `registerAgent`), which channels an agent is in,
 * which domains one may live on, and the options the gate was installed with.
 */

export {
  approveAgentDomain,
  verifyAgent,
  withdrawAgentDomain
} from "./register.js";
export type { CardSigningPin, VerifiedAgentCard } from "../a2a/card-verify.js";
export { AgentCardVerificationError } from "../a2a/fetch-json.js";
export { InvalidEndpointError } from "../a2a/endpoint.js";
export {
  getAllowedRemoteAgentDomains,
  isAdminChannel
} from "../storage/configs.js";
export {
  attachAgentChannel,
  detachAgentChannel,
  getAgent,
  getAgentChannels,
  listAgents,
  listChannelsForAgents,
  registerAgent,
  unregisterAgent,
  updateAgent,
  type AgentRow,
  type NotifyOn,
  type RegisterAgentInput,
  type UpdateAgentPatch
} from "../storage/agents.js";
export { gateOptions } from "../worker/install.js";
