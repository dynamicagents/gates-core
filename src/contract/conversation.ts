/**
 * Where a turn happened, in the platform's own coordinates, and the slices of it
 * each adapter method actually needs.
 *
 * Core stores these values and hands them back; it never parses them. Every
 * field is opaque to core: a Slack ts, a Teams conversation id, an in-memory
 * counter are all just strings here.
 */

/**
 * The full coordinates of an inbound message.
 *
 * Core keys two things off it: the A2A `contextId` (from `channelId` and
 * `threadKey`), and where a reply or a prompt is posted (from `channelId` and
 * `replyThreadId`). They differ because a message at a channel's top level
 * starts a conversation keyed by itself but may still be answered at top level.
 */
export interface ConversationRef {
  /** The id of the channel, DM or group the message is in. */
  channelId: string;
  /**
   * The id of the conversation the message belongs to: its thread root's id, or
   * the message's own when it starts one. Part of the A2A `contextId`, which is a
   * remote agent's conversation memory key, so it must stay stable for the
   * thread's lifetime.
   */
  threadKey: string;
  /** The id of the thread replies go to. `null` posts at the channel's top level. */
  replyThreadId: string | null;
  /** The id of this message, unique within its channel. */
  messageId: string;
}

/**
 * What a row that stores only the channel can supply. A continuation or a
 * cancel knows where the task was dispatched and nothing about the message, so
 * an adapter method that takes this must decide from the channel alone.
 */
export type ChannelRef = Pick<ConversationRef, "channelId">;

/** Where to post into an existing conversation: a reply, a prompt, a notice. */
export type ReplyRef = Pick<ConversationRef, "channelId" | "replyThreadId">;

/** One message, as what a stop is put on or a sign of work is shown on. */
export type MessageRef = Pick<ConversationRef, "channelId" | "messageId">;
