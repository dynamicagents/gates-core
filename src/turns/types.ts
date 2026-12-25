import type { ConversationRef, MessageRef } from "../contract/conversation.js";
import type { TurnAuthor } from "../dispatch/turn.js";
import type { ResolvedTarget } from "../routing/resolve.js";
import type { AgentTaskRow } from "../storage/agent-tasks.js";

/** A message as the adapter hands it to core: what was said, where, by whom. */
export interface InboundTurn {
  /**
   * The message's id: core takes one id once, so a redelivery of it is dropped.
   * A platform that tells of one message by several events gives them all one id.
   */
  eventId: string;
  ref: ConversationRef;
  /**
   * Whether the channel is a direct conversation with one person, which wakes the
   * gate's built-ins. Whether it is the admin channel is core's to say.
   */
  direct: boolean;
  /** The text the agents read, before the `<turn>` wrapper. */
  text: string;
  /** The text agents' names are looked for in, when it is not `text`. */
  routingText?: string;
  author: TurnAuthor;
  /** When it was written, as ISO-8601. */
  at: string;
  /**
   * Whom a question the turn's task asks should mention: its author, or
   * `STARTED_BY_PROCESS` for a turn no person asked for, an edit say.
   */
  startedBy: string;
}

/** The turn fields needed after routing. */
export type RoutedTurn = Omit<InboundTurn, "direct" | "routingText">;

/** What a MessageWorkflow is started with. Frozen, as its steps are. */
export interface MessageWorkflowParams {
  turn: RoutedTurn;
  /** When the gate took the message, in unix milliseconds: a stop since is its. */
  receivedAt: number;
  /** The agents the message wakes, resolved once. Never empty. */
  targets: ResolvedTarget[];
  /** Whether the message already shows agents working on it. */
  shown: boolean;
}

/** A person's stop, put on the message that started the work. */
export interface InboundStop {
  /** The platform's id for this delivery: a redelivery of it is dropped. */
  eventId: string;
  message: MessageRef;
  /** The platform's user who stopped it, for the logs. */
  userId: string;
}

/**
 * What a CancelWorkflow is started with: a person's stop, or a task its deadline
 * has ended. Frozen, as its steps are.
 */
export type CancelWorkflowParams = InboundStop | { expired: ExpiredTaskRef };

/** What the stop needs after the registry has decided which tasks it ended. */
export type CanceledTaskRef = Pick<
  AgentTaskRow,
  "token" | "channelId" | "messageId" | "replyThreadId"
>;

export type ExpiredTaskRef = CanceledTaskRef &
  Pick<AgentTaskRow, "deadlineSeconds">;

export function canceledTaskRef({
  token,
  channelId,
  messageId,
  replyThreadId
}: CanceledTaskRef): CanceledTaskRef {
  return { token, channelId, messageId, replyThreadId };
}
