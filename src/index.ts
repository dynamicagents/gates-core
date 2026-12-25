/**
 * `@dynamicagents/gates-core`: the platform-agnostic core of a Dynamic Agents
 * gate. The root is the adapter contract and what a deployment decides; installing
 * a gate is `@dynamicagents/gates-core/worker`.
 */

export {
  ADAPTER_CONTRACT_VERSION,
  defineAdapter,
  type AgentAuthor,
  type AgentReply,
  type GateAdapter,
  type HitlFormView,
  type HitlPromptState,
  type PostedHitlForm
} from "./contract/adapter.js";
export type { BuiltinAgent, GateBuiltins } from "./contract/builtins.js";
export type {
  ChannelRef,
  ConversationRef,
  MessageRef,
  ReplyRef
} from "./contract/conversation.js";
export type { GateEnv } from "./contract/env.js";
export {
  CONTEXT_SCOPES,
  type ContextScope,
  type GateOptions
} from "./contract/options.js";
