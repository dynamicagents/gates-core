import type { TaskLedgerChange } from "../contract/adapter.js";
import {
  getAgentTaskByToken,
  getPendingAgentTasksByEventId,
  resumeFromInput,
  suspendForInput
} from "../storage/agent-tasks.js";
import { adapter } from "../worker/install.js";

/**
 * The task ledger's state changes that an adapter's progress display cares
 * about: a task parking on a person, waking, or the last task of an event
 * finishing. Each writes the row first and then nudges the adapter through
 * `taskLedgerChanged`, so whatever it shows (a working indicator, a deadline
 * clock) re-reads the ledger now rather than at its next scheduled look.
 */

/**
 * Nudge the adapter. Best-effort: the adapter re-derives everything from
 * storage when it next looks, so a lost nudge costs lateness, never
 * correctness, and a failure is logged rather than thrown into the caller,
 * whose own write already landed. Logged at error level all the same: a
 * nudge that keeps failing is an adapter that has stopped tracking its tasks.
 */
async function ledgerChanged(
  eventId: string,
  change: TaskLedgerChange
): Promise<void> {
  try {
    await adapter().taskLedgerChanged(eventId, change);
  } catch (err) {
    console.error("[ledger] task ledger signal failed", {
      eventId,
      err: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Park a task's row on the person (`awaiting-input`), and end the budget's leg
 * there. Without the signal the wait in progress would charge the task for the
 * whole leg once it woke, the time it spent parked included. Returns whether
 * the row parked.
 */
export async function parkTask(
  token: string,
  eventId: string
): Promise<boolean> {
  const parked = await suspendForInput(token);
  if (parked) await ledgerChanged(eventId, {});
  return parked;
}

/**
 * Wake a task's row before something is sent onto it, so the turn's first
 * callbacks find it working: a joined message, on the budget it had, or a
 * person's answer (`answered`), which starts the task's own leg afresh, parked
 * or not. Returns whether the row was parked, so a send the task does not take
 * can park it again.
 */
export async function wakeTask(
  token: string,
  answered = false
): Promise<boolean> {
  const woke = await resumeFromInput(token);
  const eventId =
    woke ?? (answered ? (await getAgentTaskByToken(token))?.eventId : null);
  if (eventId) {
    await ledgerChanged(eventId, answered ? { fresh: token } : {});
  }
  return woke !== null;
}

/**
 * Tell the adapter an event's tasks have drained, once none of them is still
 * pending. A single message can wake several agents; each finishes
 * independently, so the event drains only when the last one is terminal.
 * Called at every point a task leaves the pending set: a terminal delivery, a
 * cancel, and the end of the adapter's own fan-out.
 *
 * Every fan-out row is recorded before any dispatch, so a fast terminal
 * callback never observes an incomplete sibling set. The rows are recorded
 * after the message's joins, which can take minutes against an agent slow to
 * answer, so the fan-out says when it is done (`routed`), and until then the
 * adapter does not read nothing open as drained.
 *
 * The drain check keeps the signal to the one the adapter needs: one per
 * completion would end a budget leg each time a fast sibling finished.
 */
export async function collectIfEventDrained(
  eventId: string,
  { routed = false }: { routed?: boolean } = {}
): Promise<void> {
  const pending = await getPendingAgentTasksByEventId(eventId);
  if (pending.length === 0) {
    await ledgerChanged(eventId, routed ? { routed } : {});
  }
}
