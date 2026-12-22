/**
 * The channel contract: the only thing core and a channel package both name.
 * Re-exported from the package root, so a channel author writes
 * `import { defineChannel } from "@dynamicagents/gates-core"`.
 */

export {
  CHANNEL_CONTRACT_VERSION,
  defineChannel,
  type AgentAuthor,
  type AgentReply,
  type BuiltinAgent,
  type ChannelAdapter,
  type ChannelBuiltins,
  type HitlFormView,
  type HitlPromptState,
  type PostedHitlForm,
  type TaskLedgerChange
} from "./channel.js";

export type { ChannelRef, ConversationRef, ReplyRef } from "./conversation.js";

export type { GateEnv } from "./env.js";

export type { GateOptions } from "./options.js";
