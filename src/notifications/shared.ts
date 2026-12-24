import { TaskState } from "@a2a-js/sdk";
import { sanitizeAgentReply } from "../a2a/client.js";
import { isTerminalTaskState, taskStateLabel } from "../a2a/parts.js";
import { snapshotText, type TaskSnapshot } from "../a2a/snapshot.js";
import type { AgentReply } from "../contract/adapter.js";
import { collectIfEventDrained, parkTask } from "../dispatch/ledger.js";
import { closeOpenHitlPrompts } from "../hitl/lifecycle.js";
import { parseHitlRequest } from "../hitl/protocol.js";
import {
  completeAgentTask,
  getAgentTaskByToken,
  isTerminalTaskStatus,
  recordReceivedMessageId,
  type AgentTaskRow
} from "../storage/agent-tasks.js";
import { agentRenderIdentity, type AgentRow } from "../storage/agents.js";
import { adapter } from "../worker/install.js";
import { deliverHitlRequest } from "./hitl.js";

/** A malformed task snapshot that is safe to report to a task's owner. */
export class TaskDeliveryValidationError extends Error {}

/**
 * Deliver one trusted task snapshot through the durable task ledger. Each
 * notification boundary authenticates and validates its caller before invoking
 * this function, and normalizes whatever `StreamResponse` shape it received
 * into a {@link TaskSnapshot} first; the agent's text is sanitized here
 * regardless of boundary, since even a built-in agent relays untrusted model
 * output.
 *
 * Core hands the adapter data, never text shaped for it: the reply, its
 * author, and for a failure the state it failed in. How a failure is marked is
 * the adapter's.
 */
export async function deliverTask(
  token: string,
  row: AgentTaskRow,
  agent: AgentRow,
  snapshot: TaskSnapshot
): Promise<void> {
  const state = snapshot.state;
  const text = sanitizeAgentReply(snapshotText(snapshot));
  const ref = { channelId: row.channelId, replyThreadId: row.replyThreadId };
  // Resolved per delivery rather than carried from dispatch, so a rename or a
  // regenerated avatar mid-turn takes effect on the reply it produced. Deferred
  // until we know we are posting: most status updates are deduplicated or empty,
  // and for the admin agent this resolution costs extra config reads.
  const reply = async (
    failure?: AgentReply["failure"]
  ): Promise<AgentReply> => ({
    text,
    author: await agentRenderIdentity(agent),
    ...(failure ? { failure } : {})
  });

  // Human-in-the-loop. A task asks as it works: any non-terminal update carrying
  // a HITL request DataPart is shown as a prompt, however many the task already
  // has open (see deliverHitlRequest). `input-required` is the other half: the
  // agent is idle, waiting on nothing but its open questions, so the row parks
  // and the processing clock stops. An agent that asks only once it is idle
  // sends both in one update; one that asks in prose is posted below, and the
  // reply that answers it joins the task.
  if (!isTerminalTaskState(state)) {
    const updateId = snapshot.statusMessage?.messageId;
    if (!updateId) {
      throw new TaskDeliveryValidationError(
        "non-terminal task updates must include a status.message.messageId; the gate uses this to deduplicate at-least-once delivery"
      );
    }

    // Claimed once per update, and only on a row that works: a parked row's
    // agent is idle, so an update arriving then is a progress line from before
    // the park, and what wakes a parked task (an answer, a joined message, an
    // expiry) un-parks it as the gate sends it. A redelivery repeats
    // nothing, the park least of all: it would stop the clock of a task an
    // answer or a join has since resumed. The park goes before the post, so a
    // post that fails and is retried still leaves the task parked.
    const isNew = await recordReceivedMessageId(token, updateId);
    if (isNew && state === TaskState.TASK_STATE_INPUT_REQUIRED) {
      await parkTask(token, row.eventId);
    }
    const hitl = parseHitlRequest(snapshot.statusMessage);
    if (hitl) {
      await deliverHitlRequest(token, row, agent, snapshot, hitl);
    } else if (isNew && text) {
      await adapter().deliver(ref, await reply());
    }
    return;
  }

  // A terminal task can't be continued, so a question it still has open can no
  // longer be answered; an agent that stopped waiting on one ends up here.
  //
  // Closed before the row goes terminal, not after: the boundaries drop every
  // callback for a terminal row, so a failure past that point would never be
  // retried and the prompt would stay live. Closing is idempotent, so a retry
  // after a later failure repeats nothing.
  await closeOpenHitlPrompts(token, "closed");

  // A stop is an outcome the user chose, not a failure to explain, and the
  // stop's own notice has already said so. Treat `canceled` like `completed`
  // and stay silent; only real failures get the notice.
  const isChosenOutcome =
    state === TaskState.TASK_STATE_COMPLETED ||
    state === TaskState.TASK_STATE_CANCELED;

  // Post before completion so a delivery failure leaves the row pending for a
  // retry. A replay after completion becomes a no-op at the boundary.
  if (text || !isChosenOutcome) {
    const answer = await reply(
      isChosenOutcome ? undefined : { state: taskStateLabel(state) }
    );
    // Re-read the row: the boundary's `row` was read before it verified the
    // callback, which waits on the agent's own key host, and a stop that landed
    // since then must still win. Taken after every await the agent can pace, so
    // only the adapter's own call is left between this decision and the post.
    const current = await getAgentTaskByToken(token);
    if (!current || isTerminalTaskStatus(current.status)) {
      console.log("[notifications] dropping callback for a finished task", {
        agent: row.agentName,
        taskId: row.taskId,
        status: current?.status ?? null
      });
      return;
    }
    await adapter().deliver(ref, answer);
  }

  // Tell the adapter the event drained only when this was the last pending task
  // of its fan-out; other agents woken by the same message may still be working.
  if (await completeAgentTask(token)) {
    await collectIfEventDrained(row.eventId);
  }
}
