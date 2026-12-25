import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { GateEnv } from "../contract/env.js";
import {
  cancelNotHonoredText,
  cancelTaskRow,
  type CancelOrigin
} from "../dispatch/cancel.js";
import { settleMessage } from "../dispatch/ledger.js";
import { stopMessage } from "../storage/agent-tasks.js";
import { adapter } from "../worker/install.js";
import { canceledTaskRef, type CancelWorkflowParams } from "./types.js";

/**
 * A deadline as the notice says it, in the largest unit that divides it
 * exactly: an admin may set any whole number of seconds, and a rounded one was
 * never the limit.
 */
export function deadlineLabel(seconds: number): string {
  const [size, unit] =
    seconds % 3600 === 0
      ? [3600, "hour"]
      : seconds % 60 === 0
        ? [60, "minute"]
        : [1, "second"];
  const count = seconds / size;
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * One stop, carried out: a person's, which ends every open task of the message
 * it was put on, or a deadline's, which has ended one. Each agent is asked to
 * stop, and the conversation told. One instance per event and per expired task.
 *
 * Steps: `resolve-tasks` (a person's) → per task `cancel` → `settle` → a `notice`
 * per line the conversation is told.
 */
export class CancelWorkflow extends WorkflowEntrypoint<
  GateEnv,
  CancelWorkflowParams
> {
  async run(event: WorkflowEvent<CancelWorkflowParams>, step: WorkflowStep) {
    const stop = event.payload;
    const expired = "expired" in stop ? stop.expired : null;
    const tasks =
      "expired" in stop
        ? [stop.expired]
        : await step.do("resolve-tasks", async () =>
            (await stopMessage(stop.message, event.instanceId)).map(
              canceledTaskRef
            )
          );
    // Stopped before it had any: its MessageWorkflow starts none, and says so.
    if (tasks.length === 0) return;

    const origin: CancelOrigin =
      "expired" in stop
        ? { reason: "task-timeout", actorUserId: null }
        : { reason: "user", actorUserId: stop.userId };
    const canceled = (
      await Promise.all(
        tasks.map((task) =>
          step.do(`cancel:${task.token}`, () => cancelTaskRow(task, origin))
        )
      )
    ).filter((result) => result !== null);
    const [first] = tasks;
    await step.do("settle", () => settleMessage(first));

    const notices = expired
      ? // One line whatever the agent answered: no reply lands either way.
        canceled.map(
          ({ agentName }) =>
            `⏱️ *Agent ${agentName}* didn't reply within the ${deadlineLabel(expired.deadlineSeconds)} limit, so the gate stopped it. Any later reply will be discarded.`
        )
      : [
          ...(canceled.some(({ honored }) => honored) ? ["🛑 Stopped."] : []),
          ...canceled
            .filter(({ honored }) => !honored)
            .map(({ agentName }) => cancelNotHonoredText(agentName))
        ];
    for (const [i, text] of notices.entries()) {
      await step.do(`notice:${i}`, () => adapter().notify(first, text));
    }
  }
}
