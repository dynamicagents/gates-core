/**
 * The adapter contract: the only thing core and an adapter package both name.
 * Re-exported from the package root, so an adapter author writes
 * `import { defineAdapter } from "@dynamicagents/gates-core"`.
 */

export {
  ADAPTER_CONTRACT_VERSION,
  defineAdapter,
  type AgentAuthor,
  type AgentReply,
  type BuiltinAgent,
  type GateAdapter,
  type AdapterBuiltins,
  type HitlFormView,
  type HitlPromptState,
  type PostedHitlForm,
  type TaskLedgerChange
} from "./adapter.js";

export type { ChannelRef, ConversationRef, ReplyRef } from "./conversation.js";

export type { GateEnv } from "./env.js";

export type { GateOptions } from "./options.js";
