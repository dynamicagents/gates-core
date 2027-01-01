import type { HitlAnswer, HitlRequestData } from "@dynamicagents/g2a-protocol";
import type { MessageRef, ReplyRef } from "./conversation.js";
import type { GateEnv } from "./env.js";
import type { GateOptions } from "./options.js";

/**
 * The adapter contract: everything core asks of the messaging platform people
 * talk on, and the only thing core knows about one.
 *
 * Core calls the adapter; nothing in core imports one. An adapter package
 * imports core, implements this, and is installed by the deploying gate
 * through `createGate`. Shaped by what core reaches outside itself for today,
 * and nothing more.
 *
 * The trust decisions stay in core even where the adapter supplies an input:
 * whether a channel is the admin channel, whether an agent row is a built-in
 * (by `kind`, never by tenant), and that every string an agent wrote is sanitized
 * before it is stored or shown. The adapter answers questions about its platform;
 * it never decides who may do what.
 */

/**
 * The contract version an adapter was built against. Asserted by `createGate`,
 * so a skew fails at startup with a sentence naming both versions rather than
 * a structural-type error, or a missing method, at the first message.
 */
export const ADAPTER_CONTRACT_VERSION = 2;

/** Who a reply or a prompt is shown as: the agent, under its registered look. */
export interface AgentAuthor {
  /** Already passed through {@link GateAdapter.sanitize}, on one line, when stored. */
  displayName: string;
  iconUrl: string | null;
}

/** An agent's message to the conversation, as core hands it over for posting. */
export interface AgentReply {
  /**
   * Markdown, already passed through {@link GateAdapter.sanitize}. Empty
   * only on a {@link AgentReply.failure} the agent explained with nothing.
   */
  text: string;
  author: AgentAuthor;
  /**
   * Set when the task ended in a failure state (`failed`, `rejected`, ...).
   * A2A gives a failing task no structured error, so its explanation is prose
   * shaped exactly like an answer; the adapter must mark it as a failure, and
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
   * The platform's user whose message started the task, for an adapter that
   * addresses the prompt to them. May be a sentinel naming no person (a feed
   * turn, an old row); the adapter treats anything it cannot address as no one.
   */
  startedBy: string;
}

/** A prompt that was shown, as core hands it over to change what it says. */
export interface PostedHitlForm {
  requestId: string;
  ref: ReplyRef;
  /** What {@link GateAdapter.askHuman} returned when it was posted. */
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

export interface GateAdapter<Env extends GateEnv = GateEnv> {
  /** Stable identifier, used in logs and in the skew message. */
  name: string;
  /**
   * The {@link ADAPTER_CONTRACT_VERSION} this adapter was built against. A
   * published adapter writes it as a literal: see {@link defineAdapter}.
   */
  contractVersion: number;
  /**
   * Defang text for this platform: what an agent wrote, and the name it shows.
   * Core calls it before any emptiness check and before storage, so what is
   * stored is what is shown.
   */
  sanitize(text: string): string;
  /** Post an agent's reply. Throws on failure, so the delivery is retried. */
  deliver(ref: ReplyRef, reply: AgentReply): Promise<void>;
  /**
   * Show a form and return the id it can later be changed by, or `null` when
   * the adapter posted nothing to change.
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
   * Show on a message that agents are working on it, with whatever a person can
   * stop them by. May be called again for a message that shows it already.
   */
  workStarted(message: MessageRef): Promise<void>;
  /**
   * Every task a message started has ended: take off what `workStarted` showed.
   * It may be called for a message that shows nothing, and for one that is gone,
   * and resolves for both. A throw means it may still show: core calls again
   * later, ever more rarely.
   */
  workEnded(message: MessageRef): Promise<void>;
  /**
   * Confirm a message that started no task, because the agents it woke took it
   * onto tasks they have open. They have it, which is not to say a model has read
   * it. What shows the work, and stops it, stays on the messages that started
   * those tasks.
   *
   * It is a passing sign, and the adapter takes off itself whatever it puts on.
   * Called in a Workflow step, so it may wait to do so, and a throw or an
   * eviction runs all of it again. Left out, the message is not confirmed.
   */
  messageJoined?(message: MessageRef): Promise<void>;
  /**
   * Serves what the platform calls the gate on, its webhooks, or `null` for a
   * request that is not one. Asked after core's own routes and the built-ins', so
   * it can take the place of neither. The adapter authenticates each request itself.
   */
  routes?(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response | null>;
  /**
   * Throws a `GateSetupError` for an option this platform cannot work with, such
   * as an `adminChannelId` that is not the shape of its ids. Called once, as the
   * gate is installed and after core's own checks, with core's default for each
   * option the gate left out.
   */
  checkOptions?(options: Required<GateOptions>): void;
  /**
   * The adapter's own share of the deployment's cron, such as listing the
   * platform's channels for `saveChannelNames`. All the gate's `scheduled` runs,
   * core having nothing on a cron, so a throw is what fails the run.
   */
  scheduled?(controller: ScheduledController, env: Env): Promise<void>;
}

/**
 * Fills in {@link GateAdapter.contractVersion} when the adapter gives none,
 * from this core's own constant. That is right only for an adapter that ships
 * with core, such as the test adapter. An adapter published on its own imports
 * core at runtime, so the constant it would get is the installed core's, not
 * the one it was written against, and the startup check could never fail: it
 * passes `contractVersion` as a literal.
 */
export function defineAdapter<Env extends GateEnv = GateEnv>(
  adapter: Omit<GateAdapter<Env>, "contractVersion"> & {
    contractVersion?: number;
  }
): GateAdapter<Env> {
  return {
    ...adapter,
    contractVersion: adapter.contractVersion ?? ADAPTER_CONTRACT_VERSION
  };
}
