import {
  Role,
  type Message,
  type TaskPushNotificationConfig
} from "@a2a-js/sdk";
import { A2A_ERROR_CODE } from "@a2a-js/sdk/errors";
import type { HitlAnswer } from "@dynamicagents/g2a-protocol";
import {
  cancelA2ARemote,
  sendA2ARemote,
  type A2AAccept,
  type A2ARemoteTarget,
  type CancelOutcome
} from "../a2a/client.js";
import {
  audienceFor,
  InvalidEndpointError,
  validateRemoteEndpoint
} from "../a2a/endpoint.js";
import { buildMessage, textPart } from "../a2a/parts.js";
import { signGateToken, type RemoteIdentity } from "../auth/outbound.js";
import type { ConversationRef } from "../contract/conversation.js";
import {
  buildHitlResponseParts,
  buildHitlTimeoutParts
} from "../hitl/protocol.js";
import { NOTIFICATIONS_PATH } from "../notifications/path.js";
import {
  getAgentTaskByToken,
  type AgentTaskRow
} from "../storage/agent-tasks.js";
import { getAgent, type AgentRow } from "../storage/agents.js";
import type { ContextScope } from "../contract/options.js";
import {
  getAllowedRemoteAgentDomains,
  getPublicUrl,
  isAdminChannel
} from "../storage/configs.js";
import type { HitlFormRow } from "../storage/hitl-forms.js";
import { gateEnv } from "../worker/env.js";
import { adapter } from "../worker/install.js";
import { parkTask, wakeTask } from "./ledger.js";
import {
  renderTurn,
  turnContextFromPayload,
  type TurnAuthor,
  type TurnContext
} from "./turn.js";

/** The subset of an agent registry row the dispatcher needs (Rpc-serializable). */
export interface DispatchAgentRef {
  name: string;
  kind: AgentRow["kind"];
  a2aEndpoint: string;
  /** Which agent to address at `a2aEndpoint`: see `AgentRow.tenantId`. */
  tenantId: string;
}

/**
 * The routing facts that ride on the A2A `message.metadata`. Who/where/when is
 * carried in the turn *text* (the gate-applied `<turn>` wrapper), and no
 * permission context ever crosses: the signed token is the only authority.
 *
 * Both facts travel, mirroring the registry: `agentKind` is *where* the agent
 * runs, `tenant` is *which* agent it is.
 */
export type DispatchMetadata =
  | { agentKind: "local"; tenant: string }
  | { agentKind: "remote"; tenant: string };

/**
 * One turn as dispatch sends it. Built by the adapter inside the step that
 * sends it and never cached as a step output, so its shape may change without
 * an in-flight Workflow replaying an old one.
 */
export interface DispatchPayload {
  /**
   * The platform's id for the triggering delivery: the idempotency anchor.
   * Folded with the agent instance into a deterministic {@link buildDispatchId}
   * so a re-dispatch (workflow-step retry) carries the same A2A `messageId` and
   * push `token`; a conformant remote dedupes on the `messageId` instead of
   * appending the turn twice.
   */
  eventId: string;
  /** The turn's text, before the `<turn>` wrapper. */
  text: string;
  /**
   * Where the turn happened: `channelId` and `threadKey` make the A2A
   * `contextId`, `messageId` the turn's instant. Where replies go is the task
   * row's, recorded by the adapter, so it is not needed here.
   */
  ref: Pick<ConversationRef, "channelId" | "threadKey" | "messageId">;
  /** Resolved human channel name (`general`), or null when unresolved / direct. */
  channelName: string | null;
  /** The person who wrote the turn. Only their name and id cross, inside the wrapper. */
  author: TurnAuthor;
  /** The wire metadata. */
  metadata: DispatchMetadata;
}

/**
 * A built-in agent row nothing can serve where the turn is: the installed
 * adapter declares no built-ins, or names no instance of this one in that
 * channel (the admin outside the admin channel, say). A fact about the
 * deployment, not a transient error: retrying the same call cannot succeed.
 */
export class BuiltinUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuiltinUnavailableError";
  }
}

function noBuiltinsMessage(agent: Pick<DispatchAgentRef, "name">): string {
  return (
    `agent "${agent.name}" is a built-in (kind "local"), but adapter ` +
    `"${adapter().name}" declares no built-ins, so nothing can serve it`
  );
}

/** The built-in tenant whose identity is pinned to the admin channel. */
const ADMIN_TENANT = "admin";

/**
 * Isolate-level memo of the gate's public origin (the JWT `iss` + `jku` host).
 * Written to storage by the fetch isolate on the first authenticated platform
 * request; the Workflow isolate reads it once here and caches it for its
 * lifetime. Resets on cold start (redeploy / domain change), so a changed
 * origin is picked up by the new isolate.
 */
let cachedIssuer: string | null = null;

/** Reset the isolate-level issuer cache. Only for test isolation. */
export function resetIssuerCache(): void {
  cachedIssuer = null;
}

/** Read (and memoize) the gate issuer origin from storage. */
async function resolveIssuer(): Promise<string | null> {
  if (cachedIssuer !== null) return cachedIssuer;
  const issuer = await getPublicUrl();
  if (issuer) cachedIssuer = issuer;
  return issuer;
}

/** Encode bytes as a fixed-length lowercase-alphanumeric (base36) id. */
function base36Id(bytes: Uint8Array, length: number): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return n.toString(36).padStart(length, "0").slice(-length);
}

/**
 * Deterministic per-dispatch id: `SHA-256({eventId}:{instanceKey})`
 * truncated to 96 bits and base36-encoded into a compact 19-char alphanumeric
 * token (e.g. `k3n7p2q9x4m8r5t6w1a`). Used verbatim as the A2A `messageId` (a
 * conformant remote dedupes on it) and the push `token` (so a retried dispatch
 * reuses one task row and one callback target). Same inputs give the
 * same id, so a re-send is safe; 96 bits makes a collision within the
 * short-lived task set negligible, and hashing means the id exposes neither
 * the platform's event id nor the agent key.
 */
export async function buildDispatchId(
  eventId: string,
  agent: Pick<DispatchAgentRef, "kind" | "name">
): Promise<string> {
  const input = `${eventId}:${buildAgentInstanceKey(agent)}`;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))
  );
  return base36Id(digest.subarray(0, 12), 19);
}

/**
 * Stable remote caller key derived from the registered agent row. The endpoint
 * is intentionally excluded so multiple logical agents can safely share it.
 *
 * A remote agent names its Durable Object from this, so the string is durable
 * state on the *other* side of the wire: changing its shape re-keys every remote
 * agent and their per-caller memory starts empty. The wire-literal spec pins
 * the format so a later edit has to be a decision rather than an accident.
 */
export function buildAgentInstanceKey(
  agent: Pick<DispatchAgentRef, "kind" | "name">
): string {
  return `${agent.kind}:${agent.name}`;
}

/** Canonical signed identity of the gate-agent instance calling remotely. */
function buildRemoteIdentity(
  agent: Pick<DispatchAgentRef, "kind" | "name">
): RemoteIdentity {
  return {
    key: buildAgentInstanceKey(agent),
    name: agent.name,
    kind: agent.kind
  };
}

/**
 * The A2A `contextId` for an agent called as `identity` whose `context_scope`
 * is `scope`. What each scope covers is `CONTEXT_SCOPES` in `src/contract/options.ts`.
 *
 * Every shape starts with the caller's instance key, so sibling agents sharing
 * one endpoint never share a context, and each part is encoded on its own, so
 * no value can spell the next part's name. The agent keeps one session per
 * `contextId`, so changing a shape here starts every session it covers afresh,
 * like changing {@link buildAgentInstanceKey} does; `dispatch.spec.ts` pins each
 * one. A task never sees such a change: it keeps the `contextId` it started
 * with (`AgentTaskRow.contextId`).
 */
export function buildContextId(
  identity: Pick<RemoteIdentity, "key">,
  scope: ContextScope,
  where: Pick<ConversationRef, "channelId" | "threadKey">
): string {
  const agent = `agent=${encodeURIComponent(identity.key)}`;
  const channel = `&channel=${encodeURIComponent(where.channelId)}`;
  switch (scope) {
    case "agent":
      return agent;
    case "channel":
      return agent + channel;
    case "thread":
      return agent + channel + `&thread=${encodeURIComponent(where.threadKey)}`;
    default:
      // The column has no CHECK, so a stored value outside the scopes reaches
      // here; sending no context at all would be worse than failing.
      throw new Error(
        `unknown context scope: ${String(scope satisfies never)}`
      );
  }
}

/**
 * Whether an agent is one of the adapter's built-ins, hosted in this Worker.
 *
 * Two decisions, deliberately kept on two different fields:
 *
 *  - **`kind` decides built-in vs remote.** It is set by the gate when the
 *    row is created and no admin can choose it.
 *  - **`tenantId` decides which built-in**, the same field that picks which
 *    agent at a remote endpoint, so one column means "which agent" on both
 *    paths.
 *
 * The `kind` guard has to come first and has to stay on `kind`. Routing off
 * `tenantId` alone would let a **remote agent registered with `tenantId:
 * "admin"` be dispatched into this gate's own admin**: privilege
 * escalation through a field an admin types. The adapter's built-ins are
 * consulted only after this check, so no adapter can reopen that hole.
 */
function isBuiltin(agent: Pick<AgentRow, "kind">): boolean {
  return agent.kind === "local";
}

/**
 * The identity a built-in is dispatched as, derived from the channel the turn
 * is in, so a continuation or a cancel, which know the channel and nothing
 * about the person, reach the same instance the dispatch did. Null when the
 * adapter does not name one, or declares no built-ins at all (logged).
 *
 * The admin-channel check stays here, in core, rather than in the adapter: it
 * is one of the gate's independent guards on the admin's tools (the
 * router is another), and the one that refuses a continuation or a cancel
 * aimed at the admin from somewhere that is not its channel.
 */
async function builtinIdentity(
  agent: Pick<DispatchAgentRef, "name" | "tenantId">,
  channelId: string
): Promise<RemoteIdentity | null> {
  const builtins = adapter().builtins;
  if (!builtins) {
    console.error(`[dispatch] ${noBuiltinsMessage(agent)}`);
    return null;
  }
  if (!builtins.agents.some(({ name }) => name === agent.tenantId)) return null;
  if (agent.tenantId === ADMIN_TENANT && !isAdminChannel(channelId)) {
    return null;
  }
  return builtins.identityFor(agent.tenantId, { channelId });
}

/** The gate's public origin, which every token and callback is minted against. */
async function requireIssuer(): Promise<string> {
  const issuer = await resolveIssuer();
  if (!issuer) {
    throw new Error(
      "Gate public URL has not been discovered yet. " +
        "Ensure the worker has received at least one authenticated platform request before dispatching to agents."
    );
  }
  return issuer;
}

/**
 * Where, and as whom, a call to an agent goes: one path for every agent.
 *
 * A remote agent is dialed over HTTPS at its registered endpoint, after the
 * SSRF and approved-domain checks. A built-in is hosted in this Worker: its
 * endpoint is derived rather than stored, the domain policy does not apply to
 * our own origin, and the request is handed over in-process by the adapter's
 * built-in transport instead of leaving the isolate. Everything else (the
 * signed token, the tenant, the push callback) is the same on both.
 */
async function targetFor(
  agent: DispatchAgentRef,
  identity: RemoteIdentity,
  acceptTimeoutMs?: number
): Promise<{ target: A2ARemoteTarget; issuer: string }> {
  // A refused endpoint is a verdict, not a missing precondition, so it is
  // checked before anything else can fail.
  if (!isBuiltin(agent)) {
    const allowedDomains = await getAllowedRemoteAgentDomains();
    validateRemoteEndpoint(agent.a2aEndpoint, allowedDomains); // SSRF + approved-domain defense-in-depth
  }
  const issuer = await requireIssuer();
  let endpoint = agent.a2aEndpoint;
  let transport: typeof fetch | undefined;
  if (isBuiltin(agent)) {
    const builtins = adapter().builtins;
    if (!builtins) throw new BuiltinUnavailableError(noBuiltinsMessage(agent));
    endpoint = builtins.endpoint(issuer);
    transport = builtins.transport(gateEnv());
  }
  const authToken = await signGateToken({
    audience: audienceFor(endpoint),
    issuer,
    identity,
    tenant: agent.tenantId
  });
  return {
    target: {
      endpoint,
      authToken,
      tenant: agent.tenantId,
      acceptTimeoutMs,
      transport
    },
    issuer
  };
}

/** The identity an agent is called as, or null for a built-in the adapter names no instance of there. */
async function identityFor(
  agent: DispatchAgentRef,
  channelId: string
): Promise<RemoteIdentity | null> {
  return isBuiltin(agent)
    ? builtinIdentity(agent, channelId)
    : buildRemoteIdentity(agent);
}

/**
 * {@link identityFor} where an identity has to exist. The router only wakes a
 * built-in in a channel where the adapter names an instance of it, but a row can still
 * arrive without one: attached to a channel by hand, or resolved before the
 * admin channel or the installed built-ins changed. That throws
 * {@link BuiltinUnavailableError}, so a caller can tell it from a failure worth
 * retrying.
 */
async function requireIdentityFor(
  agent: DispatchAgentRef,
  channelId: string
): Promise<RemoteIdentity> {
  const identity = await identityFor(agent, channelId);
  if (!identity) {
    throw new BuiltinUnavailableError(
      adapter().builtins
        ? `agent "${agent.name}" is a built-in (tenant "${agent.tenantId}"), ` +
            "but the adapter names no instance of it in this channel"
        : noBuiltinsMessage(agent)
    );
  }
  return identity;
}

/**
 * The `contextId` a task for `agent` starts with: {@link buildContextId} for the
 * identity the agent is called as in that channel. The message workflow decides
 * it once, when it records the task, and stores it on the task's row
 * (`AgentTaskRow.contextId`), which is what {@link dispatchToAgent} and
 * {@link joinAgentTask} then send.
 *
 * Throws {@link BuiltinUnavailableError} for a built-in row nothing can serve
 * in that channel, so one such agent need not fail the others' tasks.
 */
export async function contextIdFor(
  agent: DispatchAgentRef,
  scope: ContextScope,
  where: Pick<ConversationRef, "channelId" | "threadKey">
): Promise<string> {
  const identity = await requireIdentityFor(agent, where.channelId);
  return buildContextId(identity, scope, where);
}

/**
 * The push-notification config handed to an agent: the gate's public
 * callback URL plus the per-task validation token it must echo back. v1.0
 * flattened v0.3's nested config into `TaskPushNotificationConfig`; `id` and
 * `taskId` are assigned by the agent when it registers the config, so they go
 * out empty. The callback's real authenticator is the agent's signed JWT (see
 * `handleRemoteAgentNotification`); `token` is the correlation key.
 */
function remotePushNotificationConfig(
  issuer: string,
  token: string
): TaskPushNotificationConfig {
  return {
    tenant: "",
    id: "",
    taskId: "",
    url: `${issuer}${NOTIFICATIONS_PATH}`,
    token,
    authentication: undefined
  };
}

/**
 * The outcome of a dispatch. All agents accept a Task here and deliver their real
 * reply later to the authenticated push callback. The workflow receives the shared
 * correlation `token` and the assigned `taskId`; a contract violation (a reply
 * that isn't a Task acceptance) is surfaced as a visible error reply.
 */
export type DispatchResult =
  | { kind: "error_reply"; text: string }
  | { kind: "accepted"; token: string; taskId: string };

/**
 * User-facing explanation of a deterministic A2A protocol refusal. Each code is
 * a spec-defined verdict about the request, so the user gets the actual reason
 * instead of the generic "couldn't be reached" a retry-exhaustion would produce.
 *
 * The copy lives here rather than in the A2A errors module because that owns
 * protocol facts while dispatch owns what a user is told, and only dispatch
 * knows whose fault it is. A built-in's refusal comes from this Worker's own
 * tenants, so "contact the agent developer" would be wrong.
 */
function protocolErrorText(
  agent: Pick<DispatchAgentRef, "name" | "kind" | "tenantId">,
  code: number
): string {
  const who = `The agent *${agent.name}*`;
  let reason: string;
  switch (code) {
    case A2A_ERROR_CODE.VERSION_NOT_SUPPORTED:
      reason = `${who} rejected the request because it doesn't speak A2A v1.0.`;
      break;
    case A2A_ERROR_CODE.INVALID_PARAMS:
    case A2A_ERROR_CODE.PARSE_ERROR:
    case A2A_ERROR_CODE.INVALID_REQUEST:
      reason = `${who} rejected the request as malformed.`;
      break;
    case A2A_ERROR_CODE.UNSUPPORTED_OPERATION:
    case A2A_ERROR_CODE.METHOD_NOT_FOUND:
      reason = `${who} doesn't support the message-send operation the gate uses.`;
      break;
    case A2A_ERROR_CODE.PUSH_NOTIFICATION_NOT_SUPPORTED:
      // Not a "try again later": the gate is push-only by construction, so
      // this agent cannot deliver a reply through it at all.
      reason =
        `${who} doesn't support push notifications, which the gate ` +
        `requires to deliver replies — it can't be used with the gate.`;
      break;
    case A2A_ERROR_CODE.CONTENT_TYPE_NOT_SUPPORTED:
      reason = `${who} doesn't accept plain-text messages.`;
      break;
    case A2A_ERROR_CODE.EXTENSION_SUPPORT_REQUIRED:
      reason = `${who} requires an A2A extension the gate doesn't implement.`;
      break;
    default:
      reason = `${who} rejected the request (A2A error ${code}).`;
  }
  return isBuiltin(agent)
    ? `${reason} This is a gate bug — please check the error logs.`
    : `${reason} Please contact the agent developer.`;
}

/**
 * Fold an {@link A2AAccept} into the workflow-facing {@link DispatchResult}.
 * Shared by both dispatch branches so local and remote agents report a
 * non-accept identically, differing only in the copy each earns.
 */
function dispatchResultFor(
  accept: A2AAccept,
  agent: Pick<DispatchAgentRef, "name" | "kind" | "tenantId">,
  token: string
): DispatchResult {
  switch (accept.kind) {
    case "accepted":
      return { kind: "accepted", token, taskId: accept.taskId };
    case "protocol_error":
      return {
        kind: "error_reply",
        text: protocolErrorText(agent, accept.code)
      };
    case "contract_violation":
      return {
        kind: "error_reply",
        text: isBuiltin(agent)
          ? "Built-in agent did not provide the required task acknowledgment."
          : "Remote agent did not provide the required task acknowledgment."
      };
  }
}

/**
 * Dispatch a user message to an agent over A2A. Every agent, remote or one of
 * the adapter's built-ins on this Worker, is called the same way (see
 * {@link targetFor}): a signed token, an accept-first `SendMessage`, and a
 * reply delivered later to the push callback.
 *
 * Throws {@link BuiltinUnavailableError} for a built-in row nothing can serve
 * in the turn's channel.
 *
 * `contextId` is the one recorded on the task's row ({@link contextIdFor}), so
 * the row says exactly what the agent was told.
 */
export async function dispatchToAgent(
  agent: DispatchAgentRef,
  payload: DispatchPayload,
  contextId: string
): Promise<DispatchResult> {
  if (isBuiltin(agent) && !adapter().builtins) {
    throw new BuiltinUnavailableError(noBuiltinsMessage(agent));
  }

  // Deterministic per-dispatch id: the A2A `messageId` (dedupe key) and the
  // push `token`. Stable across retries so re-delivery is idempotent.
  const dispatchId = await buildDispatchId(payload.eventId, agent);

  // The gate owns provenance: who/where/when is inlined into the turn
  // text via the `<turn>` wrapper, once, identically for every agent.
  const text = renderTurn(payload.text, turnContextFromPayload(payload));

  const identity = await requireIdentityFor(agent, payload.ref.channelId);
  const { target, issuer } = await targetFor(agent, identity);

  const message = buildMessage({
    // Deterministic id so a retried dispatch is dedupable by the agent rather
    // than appended as a fresh turn (A2A `messageId` is the sender-set dedupe key).
    messageId: dispatchId,
    role: Role.ROLE_USER,
    parts: [textPart(text)],
    contextId,
    // The signed token is the only authority: it names the calling
    // gate-agent instance, not any platform user.
    metadata: { ...payload.metadata }
  });

  // Push-notification validation token = the same deterministic dispatch id. The
  // agent echoes it on the callback so the gate correlates it to the pending
  // task (A2A §13.2); the webhook still verifies the agent's signature against
  // its pinned card key (that JWT is the real authenticator, this token is the
  // correlation/dedupe key, stable across retries so they collapse to one row).
  const accept = await sendA2ARemote(
    target,
    message,
    remotePushNotificationConfig(issuer, dispatchId)
  );
  return dispatchResultFor(accept, agent, dispatchId);
}

/**
 * How sending a message onto an agent's open task went: taken, as the next
 * message of the conversation the task is having, or refused, by an agent
 * whose task has closed or that takes no such message, so the caller starts a
 * task with it instead. A failure that could be transient throws, so the step
 * sending it retries: the message id is the dispatch's, so a resend dedupes.
 */
export type JoinOutcome = "joined" | "refused";

/**
 * Send a message onto the open task `row` instead of starting a task beside
 * it: the same turn a dispatch would send, wrapped the same way, carrying the
 * task's id, its `contextId` and its own push token, so its callbacks land on
 * the same row.
 *
 * The `contextId` is the row's, never one built from the agent's scope now:
 * the agent refuses a message whose `contextId` is not its task's, and the
 * scope may have changed since the task started.
 *
 * The row is the caller's to wake before this and park again after a refusal
 * (`wakeTask`, `parkTask`): woken after the accept instead, the turn's first
 * callbacks could land on it still parked.
 */
export async function joinAgentTask(
  agent: DispatchAgentRef,
  row: Pick<AgentTaskRow, "token" | "taskId" | "contextId">,
  payload: DispatchPayload
): Promise<JoinOutcome> {
  if (!row.taskId) return "refused";
  const identity = await identityFor(agent, payload.ref.channelId);
  if (!identity) return "refused";
  const { target, issuer } = await targetFor(agent, identity);
  const message = buildMessage({
    messageId: await buildDispatchId(payload.eventId, agent),
    role: Role.ROLE_USER,
    taskId: row.taskId,
    contextId: row.contextId,
    referenceTaskIds: [row.taskId],
    parts: [
      textPart(renderTurn(payload.text, turnContextFromPayload(payload)))
    ],
    metadata: { ...payload.metadata }
  });
  const accept = await sendA2ARemote(
    target,
    message,
    remotePushNotificationConfig(issuer, row.token)
  );
  if (accept.kind !== "accepted") {
    console.log("[dispatch] a join was refused; starting a task instead", {
      agent: agent.name,
      taskId: row.taskId,
      accept: accept.kind
    });
    return "refused";
  }
  return "joined";
}

/** A person's answers to a HITL prompt, as the adapter captured them. */
export interface HitlSubmission {
  /** The platform's user id of whoever answered. */
  answeredBy: string;
  /** One per question id. */
  answers: Record<string, HitlAnswer>;
  /**
   * The `<turn>` the answers are sent in: whoever answered, where the question
   * was asked, and when. The adapter resolves it once, when it takes the
   * answers, so a form is sent at the size it was checked at.
   */
  turn: TurnContext;
}

/**
 * Whether a parked task was successfully handed back to its agent. `failed`
 * covers every reason the continuation could not be delivered (agent gone, no
 * endpoint, or a non-accept). `detail` carries a gate-authored sentence when
 * the agent gave an actual A2A verdict, so the notice can say what went wrong
 * instead of guessing "unreachable"; it is absent when there is nothing more
 * specific to report.
 */
type ContinuationOutcome =
  { kind: "resumed" } | { kind: "failed"; detail?: string };

/**
 * Why a continuation could not be handed back, as a gate-authored sentence,
 * or `undefined` when the generic unreachable notice is the honest answer.
 *
 * `TASK_NOT_FOUND` is meaningful on this path and nowhere else: the agent is
 * reachable and speaking A2A, it has simply forgotten the parked task, which is
 * the opposite of what "looks unreachable" would tell the user.
 */
function continuationFailureDetail(
  agent: Pick<DispatchAgentRef, "name" | "kind" | "tenantId">,
  accept: A2AAccept
): string | undefined {
  if (accept.kind !== "protocol_error") return undefined;
  if (accept.code === A2A_ERROR_CODE.TASK_NOT_FOUND) {
    return `The agent *${agent.name}* no longer has this task.`;
  }
  return protocolErrorText(agent, accept.code);
}

/**
 * Post a notice that a parked task could not be handed back to its agent: the
 * continuation was not accepted (the agent is unreachable or broke the A2A
 * contract), so the task will not resume. Mirrors how a *fresh* dispatch
 * surfaces a non-accept, so the user knows to fix the agent. Any recorded
 * answer still stands; only the handoff failed. Posted in the gate's own
 * voice, not the agent's: the agent is the thing that's broken. Best-effort: a
 * failed post is logged, never thrown.
 *
 * `detail` is a gate-authored sentence naming an actual A2A verdict the
 * agent returned. Without one we fall back to "looks unreachable", which is
 * only an inference, so it must not be stated when the agent demonstrably
 * answered.
 */
async function notifyHitlContinuationFailed(
  row: HitlFormRow,
  detail?: string
): Promise<void> {
  const text = detail
    ? `⚠️ Couldn't continue this task. ${detail}`
    : `⚠️ Couldn't reach *${row.agentName}* to continue this task — the agent looks unreachable. Please check the agent.`;
  try {
    await adapter().notify(
      { channelId: row.channelId, replyThreadId: row.replyThreadId },
      text
    );
  } catch (err) {
    console.error("[hitl] failed to post continuation-failure notice", {
      requestId: row.requestId,
      err: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Continue a task parked on a human-in-the-loop prompt. Calls the agent the way
 * {@link dispatchToAgent} does but *continues* an existing task rather than
 * starting one: the message carries the paused `taskId` + `contextId` +
 * `referenceTaskIds` (A2A multi-turn), and the push config reuses the original
 * `token` so continued callbacks land on the same task row. An accept
 * returns `"resumed"`; any failure returns `"failed"` so the caller can tell
 * the user the task did not continue. The row is the caller's to wake before
 * this and park again after a failure (`wakeTask`, `parkTask`).
 * Shared by the human-answer path ({@link resumeAgentTask}) and the TTL-timeout
 * path ({@link timeoutAgentTask}); the `messageId` is deterministic so a retried
 * continuation dedupes at the agent.
 */
async function sendTaskContinuation(
  row: HitlFormRow,
  input: {
    parts: Message["parts"];
    messageId: string;
    /** An agent's accept timeout; see `A2ARemoteTarget.acceptTimeoutMs`. */
    acceptTimeoutMs?: number;
  }
): Promise<ContinuationOutcome> {
  const agent = await getAgent(row.agentName);
  if (!agent) {
    console.error("[hitl] continuation: agent no longer registered", {
      agent: row.agentName,
      requestId: row.requestId
    });
    return { kind: "failed" };
  }
  if (!row.taskId) {
    // A parked task always has a taskId (it was accepted before it could park),
    // so this is defensive: without one there is nothing to continue.
    console.error("[hitl] continuation: request has no taskId", {
      requestId: row.requestId
    });
    return { kind: "failed" };
  }

  const ref: DispatchAgentRef = {
    name: agent.name,
    kind: agent.kind,
    a2aEndpoint: agent.a2aEndpoint,
    tenantId: agent.tenantId
  };
  const identity = await identityFor(ref, row.channelId);
  if (!identity) {
    console.error("[hitl] continuation: adapter names no instance", {
      agent: agent.name,
      channelId: row.channelId,
      requestId: row.requestId
    });
    return { kind: "failed" };
  }
  let to: Awaited<ReturnType<typeof targetFor>>;
  try {
    to = await targetFor(ref, identity, input.acceptTimeoutMs);
  } catch (err) {
    // A verdict, as an agent's refusal is: the domain was unapproved since the
    // task started, and sending again meets the same policy.
    if (!(err instanceof InvalidEndpointError)) throw err;
    console.warn("[hitl] continuation: agent endpoint rejected", {
      agent: agent.name,
      requestId: row.requestId,
      err: err.message
    });
    return {
      kind: "failed",
      detail: `The endpoint of *${agent.name}* was rejected by the security policy: ${err.message}`
    };
  }
  const { target, issuer } = to;
  const message = buildMessage({
    messageId: input.messageId,
    role: Role.ROLE_USER,
    taskId: row.taskId,
    contextId: row.contextId,
    referenceTaskIds: [row.taskId],
    parts: input.parts,
    // Typed explicitly: `buildMessage` takes an open metadata bag, so nothing
    // would have caught this drifting from `DispatchMetadata` otherwise.
    metadata: (isBuiltin(agent)
      ? { agentKind: "local", tenant: agent.tenantId }
      : {
          agentKind: "remote",
          tenant: agent.tenantId
        }) satisfies DispatchMetadata
  });
  const accept = await sendA2ARemote(
    target,
    message,
    remotePushNotificationConfig(issuer, row.token)
  );
  if (accept.kind === "accepted") return { kind: "resumed" };
  console.error("[hitl] continuation: agent did not accept", {
    agent: agent.name,
    requestId: row.requestId,
    accept: accept.kind
  });
  return { kind: "failed", detail: continuationFailureDetail(agent, accept) };
}

/**
 * The pauses before the second and third attempt to continue a task.
 *
 * An answer's whole ladder runs inside the platform interaction's
 * `ctx.waitUntil`, which the runtime cancels 30 seconds after the ack, and
 * whatever runs after the last attempt (re-opening the prompt) has to fit in
 * that too, or the answer is lost exactly as it was before there were retries.
 * With {@link CONTINUE_ACCEPT_TIMEOUT_MS} per attempt the worst case is
 * 5 + 2 + 5 + 5 + 5 = 22 seconds.
 */
const CONTINUE_RETRY_DELAYS_MS = [2_000, 5_000] as const;

/**
 * An agent's accept timeout on a continuation. Accepting one is recording it and
 * waking the parked run, not generating, so this can be a sixth of a dispatch's,
 * and has to be, for three attempts to fit {@link CONTINUE_RETRY_DELAYS_MS}' budget.
 */
const CONTINUE_ACCEPT_TIMEOUT_MS = 5_000;

/**
 * How handing a human's answer back to its task ended.
 *
 * - `resumed`: the agent accepted it.
 * - `refused`: a verdict retrying cannot change: the agent's, the endpoint
 *   policy's, or that there is no agent or task to send it to. The thread has
 *   been told; the answer stands.
 * - `undelivered`: every attempt failed without a verdict (network, timeout,
 *   5xx, `INTERNAL_ERROR`). Nothing has been told; the caller decides whether
 *   the question can be asked again.
 */
export type ResumeOutcome = "resumed" | "refused" | "undelivered";

/**
 * Resume a parked task with a human's answer. Anyone in the thread may answer:
 * being in the channel is the permission, for an answer as for a request. So
 * the answer goes in a `<turn>` naming whoever gave it, as every turn does.
 *
 * A failure that could be transient is retried after each of
 * {@link CONTINUE_RETRY_DELAYS_MS}. That is safe because the `messageId` is the same
 * on every attempt and the agent takes the first answer to a question, so a
 * retry after an accept whose response was lost gets the task back and changes
 * nothing. A refusal is not retried: the same request earns the same verdict.
 */
export async function resumeAgentTask(
  row: HitlFormRow,
  submission: HitlSubmission
): Promise<ResumeOutcome> {
  const parts = buildHitlResponseParts({
    request: row.requestJson,
    ...submission
  });
  const messageId = `${row.token}:r:${row.requestId}`;
  // Woken before it goes, as a join is, so the answer's turn finds the row
  // working, and its own leg starts afresh. Parked again if it is not taken.
  const woke = await wakeTask(row.token, true);
  const outcome = await continueTask(row, parts, messageId);
  if (outcome !== "resumed" && woke) await parkAgain(row.token);
  return outcome;
}

/** Park a row a send woke again, the send having not been taken. */
async function parkAgain(token: string): Promise<void> {
  const task = await getAgentTaskByToken(token);
  if (task) await parkTask(token, task.eventId);
}

/**
 * {@link sendTaskContinuation}, tried again while it fails without a verdict,
 * and the thread told of one that is final.
 */
async function continueTask(
  row: HitlFormRow,
  parts: Message["parts"],
  messageId: string
): Promise<ResumeOutcome> {
  for (let attempt = 1; ; attempt++) {
    let outcome: ContinuationOutcome;
    try {
      outcome = await sendTaskContinuation(row, {
        parts,
        messageId,
        acceptTimeoutMs: CONTINUE_ACCEPT_TIMEOUT_MS
      });
    } catch (err) {
      const delay: number | undefined = CONTINUE_RETRY_DELAYS_MS[attempt - 1];
      console.error("[hitl] continuation attempt failed", {
        requestId: row.requestId,
        attempt,
        lastAttempt: delay === undefined,
        err: err instanceof Error ? err.message : String(err)
      });
      if (delay === undefined) return "undelivered";
      await scheduler.wait(delay);
      continue;
    }

    if (outcome.kind === "resumed") return "resumed";
    await notifyHitlContinuationFailed(row, outcome.detail);
    return "refused";
  }
}

/**
 * End a parked task whose HITL prompt hit its TTL: send a timeout signal so the
 * agent can finalize gracefully. If the timeout signal can't be delivered (the
 * agent is unreachable), post a notice so the user learns the agent is down
 * and can fix it; the expiry note alone wouldn't reveal that.
 *
 * The prompt is expired for good by now, so no later sweep sends this again:
 * a failure that could be transient is retried here, as an answer's is.
 */
export async function timeoutAgentTask(row: HitlFormRow): Promise<void> {
  const woke = await wakeTask(row.token);
  const outcome = await continueTask(
    row,
    buildHitlTimeoutParts(row.requestId),
    `${row.token}:t:${row.requestId}`
  );
  if (outcome === "resumed") return;
  if (woke) await parkAgain(row.token);
  // A refusal has told the thread already.
  if (outcome === "undelivered") await notifyHitlContinuationFailed(row);
}

/**
 * Ask an agent to cancel an in-flight task via the standard A2A `tasks/cancel`,
 * called the way {@link dispatchToAgent} calls it (see {@link targetFor}). The
 * response is authoritative: the gate reconciles from it and expects no
 * push callback afterwards.
 *
 * `channelId` is the channel the task was dispatched in, which is what names a
 * built-in's instance.
 *
 * An endpoint the policy now rejects is an `error`, not a throw: the agent can't
 * be asked, now or on a retry, and whoever stopped the task has to hear so.
 */
export async function cancelAgentTask(
  agent: DispatchAgentRef,
  taskId: string,
  channelId: string
): Promise<CancelOutcome> {
  const identity = await identityFor(agent, channelId);
  if (!identity) {
    return {
      kind: "error",
      message: `no ${agent.tenantId} instance for channel ${channelId}`
    };
  }
  let target: A2ARemoteTarget;
  try {
    ({ target } = await targetFor(agent, identity));
  } catch (err) {
    if (!(err instanceof InvalidEndpointError)) throw err;
    return { kind: "error", message: err.message };
  }
  return cancelA2ARemote(target, taskId);
}
