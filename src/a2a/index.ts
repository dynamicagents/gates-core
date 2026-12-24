/**
 * `@dynamicagents/gates-core/a2a`: speaking A2A to an agent. Its card, the
 * endpoint and card checks made at registration, the client that sends and
 * cancels, and the views of a task's parts and push payloads.
 *
 * The JWKS cache reset is test isolation and lives in `./testing`.
 */

export * from "./card.js";
export { AgentCardVerificationError } from "./fetch-json.js";
export { resolveSigningKey } from "./signing-keys.js";
export {
  verifyAgentCardSignature,
  verifyRemoteAgentEndpoint,
  type CardSigningPin,
  type VerifiedAgentCard,
  type VerifyRemoteAgentArgs
} from "./card-verify.js";
export * from "./client.js";
export * from "./endpoint.js";
export * from "./errors.js";
export * from "./parts.js";
export * from "./snapshot.js";
