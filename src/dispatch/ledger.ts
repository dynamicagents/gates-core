import type { MessageRef } from "../contract/conversation.js";
import { getPendingAgentTasksByMessage } from "../storage/agent-tasks.js";
import {
  deleteWorkingMessage,
  saveWorkingMessage
} from "../storage/working-messages.js";
import { adapter } from "../worker/install.js";

/**
 * What a message shows while its agents work, through the adapter's
 * `workStarted` and `workEnded`. Best-effort both ways: the work goes on, and can
 * be stopped, whether it shows or not, so the adapter's failure is logged and not
 * thrown.
 */

const only = ({ channelId, messageId }: MessageRef): MessageRef => ({
  channelId,
  messageId
});

/** Whether `call` went through; one that failed is logged as `what`. */
async function attempt(
  what: string,
  message: MessageRef,
  call: () => Promise<void>
): Promise<boolean> {
  try {
    await call();
    return true;
  } catch (err) {
    console.error(`[ledger] could not ${what}`, {
      ...message,
      err: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/** Show a message as being worked on, and keep that it does. */
export async function showWorking(ref: MessageRef): Promise<void> {
  const message = only(ref);
  await attempt("show a message as being worked on", message, () =>
    adapter().workStarted(message)
  );
  // Kept afterwards, and after a failure too, which may still have shown it:
  // work that ended meanwhile took nothing off, and is looked at again.
  await attempt("keep that a message shows its work", message, () =>
    saveWorkingMessage(message)
  );
}

/**
 * Take what shows the work off a message once none of its tasks is still open.
 * One can wake several agents, each finishing on its own, so call it wherever a
 * task ends. Every task of a message is recorded before any is sent, so a fast
 * answer never finds a sibling missing.
 *
 * A message it could not be taken off stays among the working ones, and the
 * registry's alarm calls this again.
 */
export async function settleMessage(ref: MessageRef): Promise<void> {
  const message = only(ref);
  const open = await getPendingAgentTasksByMessage(
    message.channelId,
    message.messageId
  );
  if (open.length > 0) return;
  const ended = await attempt("show a message's work as ended", message, () =>
    adapter().workEnded(message)
  );
  if (ended) await deleteWorkingMessage(message);
}
