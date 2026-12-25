import type { Message } from "@a2a-js/sdk";
import { A2A_ERROR_CODE } from "@a2a-js/sdk/errors";
import type { A2AAccept } from "../a2a/client.js";
import { InvalidEndpointError } from "../a2a/endpoint.js";
import {
  identityFor,
  protocolErrorText,
  sendAgentMessage,
  type DispatchAgentRef
} from "../dispatch/dispatch.js";
import { resumeFromInput, suspendForInput } from "../storage/agent-tasks.js";
import { getAgent } from "../storage/agents.js";
import type { HitlFormRow } from "../storage/hitl-forms.js";
import { adapter } from "../worker/install.js";
import { buildHitlTimeoutParts } from "./protocol.js";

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
 * `dispatchToAgent` does but *continues* an existing task rather than
 * starting one: the message carries the paused `taskId` + `contextId` +
 * `referenceTaskIds` (A2A multi-turn), and the push config reuses the original
 * `token` so continued callbacks land on the same task row. An accept
 * returns `"resumed"`; any failure returns `"failed"` so the caller can tell
 * the user the task did not continue. The row is the caller's to wake before
 * this and park again after a failure (`resumeFromInput`, `suspendForInput`).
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

  const identity = await identityFor(agent, row.channelId);
  if (!identity) {
    console.error("[hitl] continuation: gate names no instance", {
      agent: agent.name,
      channelId: row.channelId,
      requestId: row.requestId
    });
    return { kind: "failed" };
  }
  const { token, contextId, taskId } = row;
  let accept: A2AAccept;
  try {
    accept = await sendAgentMessage(agent, identity, {
      token,
      contextId,
      taskId,
      ...input
    });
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
  parts: Message["parts"]
): Promise<ResumeOutcome> {
  const messageId = `${row.token}:r:${row.requestId}`;
  // Woken before it goes, as a join is, so the answer's turn finds the row
  // working, and its own leg starts afresh. Parked again if it is not taken.
  const woke = await resumeFromInput(row.token, true);
  const outcome = await continueTask(row, parts, messageId);
  if (outcome !== "resumed" && woke) await suspendForInput(row.token);
  return outcome;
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
  const woke = await resumeFromInput(row.token);
  const outcome = await continueTask(
    row,
    buildHitlTimeoutParts(row.requestId),
    `${row.token}:t:${row.requestId}`
  );
  if (outcome === "resumed") return;
  if (woke) await suspendForInput(row.token);
  // A refusal has told the thread already.
  if (outcome === "undelivered") await notifyHitlContinuationFailed(row);
}
