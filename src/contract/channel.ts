import type {
  HitlAnswer,
  HitlRequestData,
  RemoteIdentity
} from "@dynamicagents/g2a-protocol";
import type { JWK } from "jose";
import type { ChannelRef, ConversationRef, ReplyRef } from "./conversation.js";
import type { GateEnv } from "./env.js";

/**
 * The channel contract: everything core asks of the place people talk, and the
 * only thing core knows about one.
 *
 * Core calls the adapter; nothing in core imports a channel. A channel package
 * imports core, implements this, and is installed by the deploying gate
 * through `createGate`. Shaped by what core reaches outside itself for today,
 * and nothing more.
 *
 * The trust decisions stay in core even where the adapter supplies an input:
 * whether a channel is the admin channel, whether an agent row is a built-in
 * (by `kind`, never by tenant), the verified origin, and that every string an
 * agent wrote is sanitized before it is stored or shown. The adapter answers
 * questions about its channel; it never decides who may do what.
 */

/**
 * The contract version a channel was built against. Asserted by `createGate`,
 * so a skew fails at startup with a sentence naming both versions rather than
 * a structural-type error, or a missing method, at the first message.
 */
export const CHANNEL_CONTRACT_VERSION = 1;

/** Who a reply or a prompt is shown as: the agent, under its registered look. */
export interface AgentAuthor {
  /** Already passed through {@link ChannelAdapter.sanitizeName} when stored. */
  displayName: string;
  iconUrl: string | null;
}

/** An agent's message to the conversation, as core hands it over for posting. */
export interface AgentReply {
  /**
   * Markdown, already passed through {@link ChannelAdapter.sanitize}. Empty
   * only on a {@link AgentReply.failure} the agent explained with nothing.
   */
  text: string;
  author: AgentAuthor;
  /**
   * Set when the task ended in a failure state (`failed`, `rejected`, ...).
   * A2A gives a failing task no structured error, so its explanation is prose
   * shaped exactly like an answer; the channel must mark it as a failure, and
   * say the agent ended without a reply when `text` is empty, or a failure
   * reads as a normal answer.
   */
  failure?: { state: string };
}

/** A human-in-the-loop form to show, as core hands it over when asking. */
export interface HitlFormView {
  /** The agent-chosen id the answer comes back under. */
  requestId: string;
  /** The form, every agent-written string already sanitized. */
  request: HitlRequestData;
  author: AgentAuthor;
  /**
   * The channel user whose message started the task, for a channel that
   * addresses the prompt to them. May be a sentinel naming no person (a feed
   * turn, an old row); the adapter treats anything it cannot address as no one.
   */
  startedBy: string;
}

/** A prompt that was shown, as core hands it over to change what it says. */
export interface PostedHitlForm {
  requestId: string;
  ref: ReplyRef;
  /** What {@link ChannelAdapter.askHuman} returned when it was posted. */
  promptId: string;
  request: HitlRequestData;
  /** Set once answered: who answered, and the answer per question id. */
  answeredBy: string | null;
  answers: Record<string, HitlAnswer> | null;
}

/**
 * Why a prompt stops taking answers.
 *
 * - `answered`: someone answered it.
 * - `closed`: its task ended on the agent's own terms before anyone answered.
 * - `canceled`: its task was stopped by a person or by the processing deadline.
 * - `expired`: nobody answered within `hitlTtlSeconds`.
 */
export type HitlPromptState = "answered" | "closed" | "canceled" | "expired";

/** The ledger nudge core sends when a task of an event changes state. */
export interface TaskLedgerChange {
  /** The task a person answered: its own budget starts again, and no other's. */
  fresh?: string;
  /**
   * Every task the event will start has been recorded. Until then an event
   * with nothing open may still be routing, not drained.
   */
  routed?: boolean;
}

/** One of the channel's own agents, as its row in the agent registry is written. */
export interface BuiltinAgent {
  /**
   * Named once for two things that must be equal: the name of its row, which
   * routing wakes it by, and that row's tenant id, which dispatch maps to an
   * identity through {@link ChannelBuiltins.identityFor}. A row whose tenant id
   * differs from its name is never woken as a built-in. Lowercase.
   *
   * The name `admin` is reserved by core itself: a built-in so named is
   * dispatched and woken only in the admin channel, and that is the only
   * built-in core guards that way. A built-in holding admin powers under any
   * other name gets no such check and wakes in direct conversations, so it must
   * be called `admin`.
   */
  name: string;
  displayName: string;
  /** When it is woken in a channel it is attached to. */
  notifyOn: "mention" | "channel_messages";
}

/**
 * The channel's own agents, hosted in the deploying Worker and called exactly
 * as a remote agent is: a signed token, the same push callback, only handed
 * over in-process. Absent for a channel with none.
 *
 * Core decides an agent row is a built-in from its `kind` alone, before it
 * consults anything here, so a remote row whose tenant names a built-in is
 * never routed into one.
 */
export interface ChannelBuiltins<Env extends GateEnv = GateEnv> {
  /** The built-ins. The registry keeps a row for each, from what is said here. */
  agents: readonly BuiltinAgent[];
  /**
   * The identity a built-in tenant is called as in this channel, or `null`
   * when the channel names no instance of it. Core has already applied the
   * admin-channel check for the admin tenant; this maps the rest.
   */
  identityFor(tenant: string, ref: ChannelRef): Promise<RemoteIdentity | null>;
  /** The built-ins' A2A endpoint under the gate's own origin. */
  endpoint(issuer: string): string;
  /** Hands a request to the built-ins in-process instead of over the network. */
  transport(env: Env): typeof fetch;
  /**
   * The public key the built-ins sign their push callbacks with, and where it
   * is published, so core verifies a built-in callback like any other.
   */
  callbackKey(env: Env, origin: string): { jku: string; kid: string; jwk: JWK };
  /** Serves the built-ins' own routes, or `null` for a request that is not one. */
  routes(request: Request, env: Env): Promise<Response | null>;
}

export interface ChannelAdapter<Env extends GateEnv = GateEnv> {
  /** Stable identifier, used in logs and in the skew message. */
  name: string;
  /**
   * The {@link CHANNEL_CONTRACT_VERSION} this channel was built against. A
   * published channel writes it as a literal: see {@link defineChannel}.
   */
  contractVersion: number;
  /**
   * Whether the channel is a direct conversation with one person. Whether it
   * is the admin channel is core's decision, not the adapter's.
   */
  isDirect(ref: ChannelRef): boolean;
  /** The channel's human-readable name, or `null` when it has none. */
  channelName(ref: ChannelRef): Promise<string | null>;
  /** The message's instant as ISO-8601, for the turn's provenance. */
  turnInstant(ref: Pick<ConversationRef, "messageId">): string;
  /**
   * Defang agent-written text for this channel. Core calls it before any
   * emptiness check and before storage, so what is stored is what is shown.
   */
  sanitize(text: string): string;
  /** Defang a display name. Core calls it on every write of one. */
  sanitizeName(name: string): string;
  /** Post an agent's reply. Throws on failure, so the delivery is retried. */
  deliver(ref: ReplyRef, reply: AgentReply): Promise<void>;
  /**
   * Show a form and return the id it can later be changed by, or `null` when
   * the channel posted nothing to change.
   */
  askHuman(
    ref: ReplyRef,
    form: HitlFormView
  ): Promise<{ promptId: string | null }>;
  /** Change a shown prompt to say it no longer takes answers, and why. */
  updateHumanPrompt(
    form: PostedHitlForm,
    state: HitlPromptState
  ): Promise<void>;
  /** Post a notice in the gate's own voice, not an agent's. */
  notify(ref: ReplyRef, text: string): Promise<void>;
  /**
   * A task of `eventId` changed state; whatever the channel shows for the
   * event's progress should re-read the ledger now. Best-effort: the channel
   * re-derives from storage on its own schedule, so a lost nudge costs
   * lateness, never correctness.
   */
  taskLedgerChanged(eventId: string, change?: TaskLedgerChange): Promise<void>;
  /**
   * The channel's own share of the deployment's cron, such as reconciling its
   * directory against the channel. Called by the gate's `scheduled` before it
   * starts core's maintenance; a throw is logged and does not stop it.
   */
  scheduled?(controller: ScheduledController, env: Env): Promise<void>;
  builtins?: ChannelBuiltins<Env>;
}

/**
 * Fills in {@link ChannelAdapter.contractVersion} when the channel gives none,
 * from this core's own constant. That is right only for a channel that ships
 * with core, such as the test channel. A channel published on its own imports
 * core at runtime, so the constant it would get is the installed core's, not
 * the one it was written against, and the startup check could never fail: it
 * passes `contractVersion` as a literal.
 */
export function defineChannel<Env extends GateEnv = GateEnv>(
  channel: Omit<ChannelAdapter<Env>, "contractVersion"> & {
    contractVersion?: number;
  }
): ChannelAdapter<Env> {
  return {
    ...channel,
    contractVersion: channel.contractVersion ?? CHANNEL_CONTRACT_VERSION
  };
}
