import { settleMessage, showWorking } from "../dispatch/ledger.js";
import { resolveTargets } from "../routing/resolve.js";
import { getOpenAgentTaskInThread } from "../storage/agent-tasks.js";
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
  const { eventId, ref } = turn;
  const targets = await resolveTargets({
    channelId: ref.channelId,
    text: turn.routingText ?? turn.text
  });
  if (targets.length === 0) {
    console.log("[gate] no agent woken", { eventId, channelId: ref.channelId });
    return;
  }

  // An agent with a task open in the thread takes the message onto it, so only
  // a message that starts a task shows work of its own. Shown now rather than
  // after the Workflow's cold start, which decides for good. A lookup that fails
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
  const [started] = await Promise.all([
    startWorkflow(gateEnv().MESSAGE_WORKFLOW, eventId, {
      turn,
      targets,
      shown
    }),
    shown ? showWorking(ref) : undefined
  ]);
  if (started) return;
  await settleMessage(ref);
  await adapter().notify(
    ref,
    "⚠️ This message didn't reach its agents: the gate couldn't start handling it. Please send it again."
  );
}

/** Stop every task a message started. Run it off the ack, as {@link receiveTurn}. */
export async function receiveStop(stop: InboundStop): Promise<void> {
  await startWorkflow(gateEnv().CANCEL_WORKFLOW, stop.eventId, stop);
}
