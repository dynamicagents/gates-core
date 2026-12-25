import { settleMessage } from "../dispatch/ledger.js";
import { expireHitlRequests } from "../hitl/lifecycle.js";
import {
  expireAgentTasks,
  expiryHandled,
  getRejectedAgentTasks,
  rejectionReported,
  sweepStaleAgentTasks
} from "../storage/agent-tasks.js";
import { takeDueWorkingMessages } from "../storage/working-messages.js";
import { gateEnv } from "../worker/env.js";
import { adapter } from "../worker/install.js";
import { startWorkflow } from "./start.js";
import { canceledTaskRef } from "./types.js";

/**
 * Hand each task past its deadline to a CancelWorkflow, as a person's stop is.
 * The task is over already. Asking its agent and telling its thread can each take
 * minutes to go through, which is a Workflow's to spend and not the registry's. A
 * task no Workflow could be started for stays due, for the next alarm.
 */
async function stopExpiredTasks(): Promise<void> {
  for (const expired of await expireAgentTasks()) {
    // A task expires once, so its token names the one instance it has.
    if (
      await startWorkflow(
        gateEnv().CANCEL_WORKFLOW,
        `expired-${expired.token}`,
        {
          expired: {
            ...canceledTaskRef(expired),
            deadlineSeconds: expired.deadlineSeconds
          }
        }
      )
    ) {
      await expiryHandled(expired.token);
    }
  }
}

/**
 * Tell the thread of a reply the gate turned away. Nothing is stopped for it: a
 * rejected delivery is no decision to stop, and the agent may yet get one
 * through before its deadline. A thread that could not be told is told at a later
 * alarm.
 */
async function reportRejectedDeliveries(): Promise<void> {
  for (const task of await getRejectedAgentTasks()) {
    try {
      await adapter().notify(
        task,
        `*Agent ${task.agentName}* failed to deliver a reply: ${task.lastError}. If you don't hear back, please contact the agent developer.`
      );
      await rejectionReported(task.token);
    } catch (err) {
      console.error("[due] could not report a rejected delivery", {
        agent: task.agentName,
        token: task.token,
        err: err instanceof Error ? err.message : String(err)
      });
    }
  }
}

async function settleWorkingMessages(): Promise<void> {
  for (const message of await takeDueWorkingMessages()) {
    await settleMessage(message);
  }
}

/**
 * Settle everything the registry's alarm was set for, and drop old rows. It runs
 * in the registry, and reaches it as any other caller does. Never throws: what
 * one part could not settle is still due, and keeps no other part from running.
 */
export async function settleDue(): Promise<void> {
  try {
    // Before anything is ended or taken: with no adapter, nobody could be told.
    adapter();
  } catch (err) {
    console.error("[due] nothing settled", {
      err: err instanceof Error ? err.message : String(err)
    });
    return;
  }
  for (const settle of [
    stopExpiredTasks,
    reportRejectedDeliveries,
    settleWorkingMessages,
    expireHitlRequests,
    sweepStaleAgentTasks
  ]) {
    try {
      await settle();
    } catch (err) {
      console.error("[due] could not settle what is due", {
        part: settle.name,
        err: err instanceof Error ? err.message : String(err)
      });
    }
  }
}
