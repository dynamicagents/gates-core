/**
 * `@dynamicagents/gates-core/agents`: what the agent that administers a gate
 * calls to register a remote agent, and to say which domains one may live on.
 */

export { AgentCardVerificationError } from "../a2a/fetch-json.js";
export { InvalidEndpointError } from "../a2a/endpoint.js";
export type { CardSigningPin, VerifiedAgentCard } from "../a2a/card-verify.js";
export {
  approveAgentDomain,
  verifyAgent,
  withdrawAgentDomain
} from "./register.js";
