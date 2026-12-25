import {
  ClientFactory,
  JsonRpcTransportFactory,
  type Client
} from "@a2a-js/sdk/client";
import { A2A_ERROR_CODE } from "@a2a-js/sdk/errors";
import {
  A2A_PROTOCOL_VERSION,
  AgentCard,
  type Message,
  type TaskPushNotificationConfig
} from "@a2a-js/sdk";
import { adapter } from "../worker/install.js";

/**
 * Where to send an A2A message: a base URL whose card is already known from
 * registration, with every request carrying the gate identity JWT
 * (`authToken`). Agents reply *asynchronously* via push notification —
 * {@link sendA2ARemote} only waits for the accept (a Task ack), never for
 * generation.
 */
export interface A2ARemoteTarget {
  endpoint: string;
  authToken: string;
  /**
   * Which agent at `endpoint` to address — the remote refuses a request that
   * names none, since one endpoint may serve several and none is the default.
   */
  tenant: string;
  /**
   * How long to wait for the accept before aborting it. Defaults to
   * {@link ACCEPT_TIMEOUT_MS}; a caller running on a shorter clock than a
   * Workflow step — a HITL answer, inside the request's `waitUntil` — passes its
   * own so a hung agent cannot outlive the time it has left.
   */
  acceptTimeoutMs?: number;
  /**
   * What carries the request instead of the network. A built-in agent is a core
   * tenant on this same Worker, so dispatch hands its mounted A2A handler here
   * and the call never leaves the isolate — the token, tenant and push config
   * are exactly what a remote agent receives.
   */
  transport?: typeof fetch;
}

/**
 * Abort a remote *accept* that hangs. This only covers the initial handshake
 * (the remote must return a `submitted`/`working` Task immediately, A2A §7.2), not
 * generation — so it can be short. The reply itself arrives later via the
 * push-notification callback, so no gate request ever blocks on the model.
 */
const ACCEPT_TIMEOUT_MS = 30_000;

/** Hard cap on an agent reply before it reaches the channel (untrusted output). */
const MAX_REPLY_CHARS = 16_000;

/**
 * The `fetch` a target's requests go through: the gate JWT as a Bearer token on
 * each, over `transport` when the target has one. The timeout covers the
 * response's body as well as its headers.
 *
 * A redirect is refused, not followed: the approved-domain check ran on the
 * endpoint alone, and a 307 would send the message on to a host it never saw.
 */
function targetFetch(target: A2ARemoteTarget): typeof fetch {
  const { transport = fetch, acceptTimeoutMs = ACCEPT_TIMEOUT_MS } = target;
  return (async (input: RequestInfo, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${target.authToken}`);
    const res = await transport(input, {
      ...init,
      headers,
      // Workers has no `"error"` mode, so the refusal is ours to make below.
      redirect: "manual",
      signal: AbortSignal.timeout(acceptTimeoutMs)
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error(
        `the agent's endpoint answered with a redirect (HTTP ${res.status}), which the gate does not follow`
      );
    }
    return res;
  }) as typeof fetch;
}

/**
 * Sanitize an agent reply before it reaches the channel: the installed
 * adapter's `sanitize` (strip what the platform would act
 * on, such as a channel-wide mention, so a hostile agent can't notify everyone)
 * plus a length cap so it can't flood the conversation. Applied at the
 * delivery boundary for every agent, built-ins included, because even a
 * built-in agent relays untrusted model output; callers check emptiness and
 * store only what this returns.
 */
export function sanitizeAgentReply(text: string): string {
  const safe = adapter().sanitize(text);
  return safe.length > MAX_REPLY_CHARS
    ? `${safe.slice(0, MAX_REPLY_CHARS)}…`
    : safe;
}

/**
 * Build a remote A2A client that talks to the endpoint we already resolved.
 *
 * Built `createFromAgentCard` over a locally-synthesized card rather than
 * `createFromUrl`, which would
 * re-download the agent's card on **every send** and POST to whatever that live
 * document happens to advertise. Three things were wrong with that:
 *
 *  - The audience is computed from the stored endpoint while the request went to
 *    the card's URL, so the two silently disagreed for any agent whose card did
 *    not advertise the exact path an admin had typed. That is a 401 on every
 *    dispatch, from a mismatch nothing surfaced.
 *  - `validateRemoteEndpoint` ran against the stored value, not the URL actually
 *    dialed, so the SSRF policy guarded a string we were no longer using.
 *  - The card was re-fetched unverified, so the signing key pinned at
 *    registration constrained registration and nothing else.
 *
 * `verifyRemoteAgentEndpoint` resolves the endpoint from the signed card once,
 * at registration, and it is stored. Using it verbatim here makes the POST
 * target, the stored row and the `aud` one value, and costs one fewer network
 * round trip per turn.
 */
function buildRemoteClient(target: A2ARemoteTarget): Promise<Client> {
  return new ClientFactory({
    transports: [
      new JsonRpcTransportFactory({ fetchImpl: targetFetch(target) })
    ]
  }).createFromAgentCard(
    AgentCard.fromJSON({
      supportedInterfaces: [
        {
          url: target.endpoint,
          protocolBinding: "JSONRPC",
          protocolVersion: A2A_PROTOCOL_VERSION
        }
      ]
    })
  );
}

/**
 * The code of the JSON-RPC error an agent answered with, or null when nothing
 * spoke A2A (DNS, TLS, a timeout, a 5xx), which is worth retrying.
 *
 * Read off the error rather than tested with `instanceof`: the SDK bundles
 * `/client` and `/errors` separately, each with its own copy of the error
 * classes, so the one the client throws is never the one importable here.
 */
function a2aErrorCode(err: unknown): number | null {
  const code = (err as { envelopeCode?: unknown } | null)?.envelopeCode;
  return typeof code === "number" ? code : null;
}

/** How sending a message to an agent ended. A transport failure throws. */
export type A2AAccept =
  /** The agent took the turn onto this task. */
  | { kind: "accepted"; taskId: string }
  /** It answered with no Task, or one without an id. */
  | { kind: "contract_violation" }
  /** It understood the request and refused it, so sending it again is pointless. */
  | { kind: "protocol_error"; code: number };

/**
 * Send one message to an agent and return as soon as it has taken it.
 *
 * `returnImmediately: true` is v1.0's replacement for v0.3's `blocking: false`:
 * the agent answers with the `submitted` Task, and its reply arrives later on
 * the push callback, so no gate request ever waits on a model.
 *
 * An error envelope is a verdict about the request and is returned, for the
 * caller to say what is wrong. `INTERNAL_ERROR` is the one code that describes
 * a fault inside the agent instead, so it throws like a transport failure and
 * is retried.
 */
export async function sendA2ARemote(
  target: A2ARemoteTarget,
  message: Message,
  taskPushNotificationConfig: TaskPushNotificationConfig
): Promise<A2AAccept> {
  const client = await buildRemoteClient(target);
  const { contextId } = message;
  try {
    const result = await client.sendMessage({
      tenant: target.tenant,
      message,
      configuration: {
        acceptedOutputModes: ["text/plain"],
        taskPushNotificationConfig,
        historyLength: undefined,
        returnImmediately: true
      },
      metadata: undefined
    });
    // Only a `Message` carries a `messageId`; v1.0 dropped the discriminator.
    if (!("messageId" in result) && result.id.trim()) {
      return { kind: "accepted", taskId: result.id };
    }
    console.error("[a2a] agent accepted without a Task id", { contextId });
    return { kind: "contract_violation" };
  } catch (err) {
    const code = a2aErrorCode(err);
    // The original error, not a wrapper: its message reaches the user.
    if (code === null || code === A2A_ERROR_CODE.INTERNAL_ERROR) throw err;
    console.error("[a2a] agent refused the request", {
      contextId,
      code,
      err: err instanceof Error ? err.message : String(err)
    });
    return { kind: "protocol_error", code };
  }
}

/**
 * Ask an agent to cancel a task. Returns whether it has stopped: canceled, over
 * already, or a task it does not have. False means it does not implement
 * cancellation, or the request failed, and the task may run on (A2A §7.5:
 * cancellation is attempted, not guaranteed).
 *
 * Its answer is final: a conformant agent sends no push callback after a
 * cancellation.
 */
export async function cancelA2ARemote(
  target: A2ARemoteTarget,
  taskId: string
): Promise<boolean> {
  const client = await buildRemoteClient(target);
  try {
    await client.cancelTask({
      tenant: target.tenant,
      id: taskId,
      metadata: undefined
    });
    return true;
  } catch (err) {
    const code = a2aErrorCode(err);
    if (
      code === A2A_ERROR_CODE.TASK_NOT_CANCELABLE ||
      code === A2A_ERROR_CODE.TASK_NOT_FOUND
    ) {
      return true;
    }
    console.error("[a2a] agent did not take the cancel", {
      taskId,
      code,
      err: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}
