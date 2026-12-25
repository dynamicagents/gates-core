import { showWorking } from "../dispatch/ledger.js";
import { resolveTargets } from "../routing/resolve.js";
import {
  getOpenAgentTaskInThread,
  getPendingAgentTasksByMessage
} from "../storage/agent-tasks.js";
import { gateEnv } from "../worker/env.js";
import { adapter } from "../worker/install.js";
import { startWorkflow } from "./start.js";
import type { InboundStop, InboundTurn } from "./types.js";

/**
 * Hand a message to whichever agents it wakes. Run it off the platform's ack, in
 * `ctx.waitUntil`: it returns once a MessageWorkflow has the message, and says so
 * in the conversation when none could be started.
 */
export async function receiveTurn(turn: InboundTurn): Promise<void> {
  const receivedAt = Date.now();
  const { eventId, ref, text, author, at, startedBy } = turn;
  const targets = await resolveTargets({
    channelId: ref.channelId,
    direct: turn.direct,
    text: turn.routingText ?? turn.text
  });
  if (targets.length === 0) {
    console.log("[gate] no agent woken", { eventId, channelId: ref.channelId });
    return;
  }

  // An agent with a task open in the thread takes the message onto it, so only
  // a message that starts a task shows work of its own. Shown from here rather
  // than after the Workflow's cold start, which decides for good. A lookup that fails
  // reads as no task open.
  const open = await Promise.all(
    targets.map(({ agent }) =>
      getOpenAgentTaskInThread(agent.name, ref.channelId, ref.threadKey).catch(
        (err: unknown) => {
          console.error("[gate] open-task lookup failed", {
            eventId,
            agent: agent.name,
            err: err instanceof Error ? err.message : String(err)
          });
          return null;
        }
      )
    )
  );
  const shown = open.some((task) => !task);
  const start = await startWorkflow(gateEnv().MESSAGE_WORKFLOW, eventId, {
    turn: { eventId, ref, text, author, at, startedBy },
    receivedAt,
    targets,
    shown
  });
  // Only by the delivery that started it: one that comes again later may find the
  // work over, with nothing left to take off what it would show.
  if (start === "created" && shown) await showWorking(ref);
  if (start) return;
  await adapter().notify(
    ref,
    "⚠️ This message didn't reach its agents: the gate couldn't start handling it. Please send it again."
  );
}

/**
 * Stop every task a message started, and whatever it has yet to start. Run it off
 * the ack, as {@link receiveTurn}: it says so in the conversation when no
 * CancelWorkflow could be started, and agents are working on.
 */
export async function receiveStop(stop: InboundStop): Promise<void> {
  if (await startWorkflow(gateEnv().CANCEL_WORKFLOW, stop.eventId, stop)) {
    return;
  }
  const { channelId, messageId } = stop.message;
  const [task] = await getPendingAgentTasksByMessage(channelId, messageId);
  if (!task) return;
  await adapter().notify(
    task,
    "⚠️ Nothing was stopped: the gate couldn't start handling it. Please try again."
  );
}
