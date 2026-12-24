import { closeOpenHitlPrompts } from "../hitl/lifecycle.js";
import {
  markAgentTaskCanceled,
  markCancelRequested,
  type AgentTaskRow
} from "../storage/agent-tasks.js";
import { getAgent } from "../storage/agents.js";
import { cancelAgentTask, type DispatchAgentRef } from "./dispatch.js";

/**
 * What happened to one task when we tried to stop it.
 * - `stopped`: canceled, already terminal, unknown to the agent, or intent
 *   recorded for a not-yet-accepted task (all "it will stop / is stopped"
 *   from the user's view).
 * - `unsupported`: the agent doesn't implement cancellation; it keeps running.
 * - `error`: a transport/other failure; the agent may keep running.
 *
 * All three terminalize the row (see {@link cancelAndReconcile}); the distinction
 * only decides what the user is told.
 */
export type CancelRowKind = "stopped" | "unsupported" | "error";

/**
 * Mark the row `canceled`, then ask the agent to stop `taskId`: the row is
 * terminal **whatever the agent answers**.
 *
 * Cancellation is *attempted*, not guaranteed (A2A §7.5): on `unsupported` or
 * `error` the agent may well run to completion and deliver. A stop is a
 * decision about whether the user wants the answer at all, so once one is
 * issued the task is over here: the row goes terminal, and the reply, if it
 * ever arrives, is dropped at the notification boundary with a 200 (which also
 * stops the remote's retry ladder rather than inviting it to hammer us).
 *
 * The row goes terminal *before* the call, not after it. The call goes to the
 * agent being stopped, which decides how long it takes to answer (up to the
 * accept timeout), and a row still `pending` while it waits would let that
 * agent's callback through the boundary: a stop the stopped party could
 * outrun. Since nothing the agent answers changes the row, nothing is lost by
 * not waiting for the answer first.
 *
 * The kind is still returned, because "we stopped it" and "it refused to stop"
 * are different things to *say*, even though the ledger treats them alike.
 *
 * Any prompt the task had open is closed with it: the run is over, so the
 * pending question no longer stands. Here rather than at a caller, because a
 * stop that landed before the task's id was known is carried out by the
 * dispatch, and an agent may have asked by then. Neither the closing nor the ask
 * keeps the other from being tried: a failure of either is thrown once both have
 * settled, and calling this again repeats both safely.
 */
export async function cancelAndReconcile(
  agent: DispatchAgentRef,
  taskId: string,
  token: string,
  channelId: string
): Promise<CancelRowKind> {
  await markAgentTaskCanceled(token);
  const [asked, closed] = await Promise.allSettled([
    cancelAgentTask(agent, taskId, channelId),
    closeOpenHitlPrompts(token, "canceled")
  ]);
  if (asked.status === "rejected") throw asked.reason;
  if (closed.status === "rejected") throw closed.reason;
  switch (asked.value.kind) {
    case "canceled":
    case "not_cancelable":
    case "not_found":
      return "stopped";
    case "unsupported":
      return "unsupported";
    case "error":
      return "error";
  }
}

/** Why a task was stopped. Recorded in the log line; the ledger keeps only `canceled`. */
export type CancelReason = "user" | "task-timeout";

/** Who or what issued a stop, for the one log line that records it. */
export interface CancelOrigin {
  reason: CancelReason;
  /** The platform's user id of whoever stopped it; null when the gate timed the task out. */
  actorUserId: string | null;
}

/** What one row's cancel attempt produced, for the caller's user-facing summary. */
export interface CancelRowResult {
  agentName: string;
  kind: CancelRowKind;
}

/**
 * Stop one non-terminal task via the standard A2A `tasks/cancel`, reconciling the
 * gate ledger from the (synchronous) response: a conformant agent sends no
 * push callback after cancellation, so the gate is the source of truth here.
 *
 * Shared by both triggers: a person's stop and the gate's own
 * processing-deadline cancel. They differ only in what the user is told and in
 * the `origin` recorded below.
 *
 * Handles the taskId race: if the accept hasn't returned a taskId yet, record a
 * `cancelRequested` intent instead. If that atomic mark reveals the accept just
 * committed (taskId now present), cancel directly; otherwise the dispatch's
 * accept path honors the intent. Exactly one cancel fires either way.
 */
export async function cancelTaskRow(
  row: AgentTaskRow,
  origin: CancelOrigin
): Promise<CancelRowResult> {
  // The only record of *who* stopped a task: the actor is not a column, and the
  // ledger keeps a single `canceled` status for both triggers.
  console.log("[cancel] canceling task", {
    reason: origin.reason,
    actorUserId: origin.actorUserId,
    agent: row.agentName,
    token: row.token,
    taskId: row.taskId,
    eventId: row.eventId,
    channelId: row.channelId,
    messageId: row.messageId
  });

  const agent = await getAgent(row.agentName);
  if (!agent) {
    // Agent deregistered mid-flight: nothing to cancel; reconcile the row.
    await markAgentTaskCanceled(row.token);
    return { agentName: row.agentName, kind: "stopped" };
  }
  const ref: DispatchAgentRef = {
    name: agent.name,
    kind: agent.kind,
    a2aEndpoint: agent.a2aEndpoint,
    tenantId: agent.tenantId
  };

  let taskId = row.taskId;
  if (!taskId) {
    const mark = await markCancelRequested(row.token);
    // Row completed/purged between resolve and now, or intent recorded for a
    // task whose taskId is still unknown: the accept path (dispatch) honors it.
    if (!mark.matched || !mark.taskId) {
      return { agentName: row.agentName, kind: "stopped" };
    }
    taskId = mark.taskId; // accept raced in: cancel directly now
  }

  const kind = await cancelAndReconcile(ref, taskId, row.token, row.channelId);
  return { agentName: row.agentName, kind };
}
