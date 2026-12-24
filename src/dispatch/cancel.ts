import { closeOpenHitlPrompts } from "../hitl/lifecycle.js";
import {
  getAgentTaskByToken,
  markAgentTaskCanceled,
  type AgentTaskRow
} from "../storage/agent-tasks.js";
import { getAgent } from "../storage/agents.js";
import { cancelAgentTask } from "./dispatch.js";

/** Who or what issued a stop, for the one log line that records it. */
export interface CancelOrigin {
  reason: "user" | "task-timeout";
  /** The platform's user id of whoever stopped it; null when the gate timed the task out. */
  actorUserId: string | null;
}

/** What stopping one task came to, for what the conversation is told. */
export interface CancelRowResult {
  agentName: string;
  /**
   * Whether the agent has stopped, or will as soon as its accept names the task.
   * False when it takes no stop or could not be asked, and may run on.
   */
  honored: boolean;
}

/**
 * Stop one task, for a person or for its deadline: end its row, close the
 * prompts it had open, and ask the agent to stop. Returns `null` for a task that
 * finished first. A failure is thrown once everything has been tried, and calling
 * it again for a task it has stopped repeats all of it safely.
 *
 * Cancellation is *attempted*, not guaranteed (A2A §7.5): the agent may well run
 * to completion and deliver. A stop is a decision about whether the user wants
 * the answer at all, so once one is issued the task is over here, whatever the
 * agent answers, and a reply that still arrives is dropped at the notification
 * boundary with a 200, which also stops the remote's retry ladder.
 *
 * So the row ends *before* the agent is asked. The call goes to the party being
 * stopped, which decides how long it takes to answer, and a row still open while
 * it waits would let that agent's callback through: a stop the stopped party
 * could outrun.
 *
 * A task whose accept has not returned has no id to ask with. Its dispatch finds
 * the row over and asks then (`updateAgentTaskTaskId`).
 */
export async function cancelTaskRow(
  task: Pick<AgentTaskRow, "token">,
  origin: CancelOrigin
): Promise<CancelRowResult | null> {
  // The write's own answer first: its task id and the dispatch's backfill of
  // it are serialized, so only one of the two asks the agent. A task that was
  // over already is one that finished, or one stopped before this call: there both
  // may ask, and an agent asked twice says the task is over.
  const row =
    (await markAgentTaskCanceled(task.token)) ??
    (await getAgentTaskByToken(task.token));
  if (row?.status !== "canceled") return null;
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
  const [honored, closed] = await Promise.allSettled([
    !agent || !row.taskId || cancelAgentTask(agent, row.taskId, row.channelId),
    closeOpenHitlPrompts(row.token, "canceled")
  ]);
  if (honored.status === "rejected") throw honored.reason;
  if (closed.status === "rejected") throw closed.reason;
  return { agentName: row.agentName, honored: honored.value };
}

/** What the conversation is told of a stop the agent did not take. */
export function cancelNotHonoredText(agentName: string): string {
  return `*Agent ${agentName}* couldn't be stopped mid-run. It may keep running, but its reply will be discarded.`;
}
