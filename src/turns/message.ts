import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { InvalidEndpointError } from "../a2a/endpoint.js";
import type { GateEnv } from "../contract/env.js";
import { cancelNotHonoredText } from "../dispatch/cancel.js";
import {
  BuiltinUnavailableError,
  buildDispatchId,
  cancelAgentTask,
  contextIdFor,
  dispatchToAgent,
  joinAgentTask,
  type DispatchPayload,
  type JoinOutcome
} from "../dispatch/dispatch.js";
import { settleMessage, showWorking } from "../dispatch/ledger.js";
import type { ResolvedTarget } from "../routing/resolve.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  getOpenAgentTaskInThread,
  isTerminalTaskStatus,
  markAgentTaskCanceled,
  resumeFromInput,
  suspendForInput,
  updateAgentTaskTaskId,
  type AgentTaskRow
} from "../storage/agent-tasks.js";
import { adapter } from "../worker/install.js";
import type { InboundTurn, MessageWorkflowParams } from "./types.js";

type OpenTask = Pick<AgentTaskRow, "token" | "taskId" | "contextId">;

/**
 * How long a message waits for a task in its thread to finish being accepted:
 * past one dispatch attempt's accept timeout (`ACCEPT_TIMEOUT_MS` in
 * `src/a2a/client.ts`), with room to spare.
 */
const ACCEPT_WAIT_MS = 45_000;
const ACCEPT_POLL_MS = 500;

/**
 * The open task each target's agent already has in the turn's thread, or `null`
 * where it has none: the message joins those, and starts a task only for the
 * rest. A task still waiting on its accept (no task id yet) is waited for,
 * bounded, so two quick messages do not start two tasks; one that never gets its
 * id in time is passed over.
 */
async function openTasksFor(
  { ref }: InboundTurn,
  targets: ResolvedTarget[]
): Promise<(OpenTask | null)[]> {
  return Promise.all(
    targets.map(async ({ agent }) => {
      const deadline = Date.now() + ACCEPT_WAIT_MS;
      for (;;) {
        const row = await getOpenAgentTaskInThread(
          agent.name,
          ref.channelId,
          ref.threadKey
        );
        if (!row) return null;
        if (row.taskId) {
          const { token, taskId, contextId } = row;
          return { token, taskId, contextId };
        }
        if (Date.now() >= deadline) return null;
        await scheduler.wait(ACCEPT_POLL_MS);
      }
    })
  );
}

function payloadFor(
  turn: InboundTurn,
  target: ResolvedTarget
): DispatchPayload {
  return {
    eventId: turn.eventId,
    text: turn.text,
    ref: turn.ref,
    channelName: target.channelName,
    author: turn.author
  };
}

function unreachableText(agentName: string, err: unknown): string {
  const reason = (err instanceof Error ? err.message : String(err))
    .replace(/\s+/g, " ")
    .trim();
  const shown = reason.length <= 240 ? reason : `${reason.slice(0, 237)}...`;
  return (
    "This agent couldn't be reached after several attempts. It may be down or " +
    `misconfigured, please contact the agent developer. (Agent: *${agentName}*.)` +
    (shown ? ` Last error: ${shown}` : "")
  );
}

/**
 * Record a task for each target, all of them before any is sent, so a fast
 * answer never finds a sibling missing. Each row fixes what its dispatch and
 * every later join will send, and starts the task's clock.
 *
 * A built-in nothing serves in this channel gets no row, and the reason in its
 * place: that is one agent's failure, and a final one.
 */
async function recordTasks(
  turn: InboundTurn,
  targets: ResolvedTarget[]
): Promise<({ token: string } | { refused: string })[]> {
  return Promise.all(
    targets.map(async ({ agent }) => {
      let contextId: string;
      try {
        contextId = await contextIdFor(agent, agent.contextScope, turn.ref);
      } catch (err) {
        if (!(err instanceof BuiltinUnavailableError)) throw err;
        console.error("[message] built-in agent unavailable", {
          agent: agent.name,
          err: err.message
        });
        return {
          refused: `The agent *${agent.name}* could not be reached because this gate does not host it. Please contact the gate administrator.`
        };
      }
      const token = await buildDispatchId(turn.eventId, agent);
      await createAgentTask({
        token,
        taskId: null,
        agentName: agent.name,
        ...turn.ref,
        eventId: turn.eventId,
        startedBy: turn.startedBy,
        contextId
      });
      return { token };
    })
  );
}

/**
 * Send a recorded task to its agent. Returns what the conversation should be
 * told, or `null` when the task is under way or was stopped as asked.
 *
 * What is final is returned: an endpoint the policy rejects, and a refusal the
 * agent gave a reason for. Anything else throws, and the step sends it again,
 * which is safe because the message id is the same each time.
 *
 * A stop can land before the send, which then never happens, or during it. The
 * backfill of the task's id says which, in one statement, so the agent is asked
 * to stop here exactly when whoever stopped the task had no id to ask with.
 */
async function sendTask(
  turn: InboundTurn,
  target: ResolvedTarget,
  token: string
): Promise<string | null> {
  const { agent } = target;
  const row = await getAgentTaskByToken(token);
  if (!row || (isTerminalTaskStatus(row.status) && !row.taskId)) return null;

  let refusal: string;
  try {
    const result = await dispatchToAgent(
      agent,
      payloadFor(turn, target),
      row.contextId
    );
    if (result.kind === "accepted") {
      if (!(await updateAgentTaskTaskId(token, result.taskId))) return null;
      return (await cancelAgentTask(agent, result.taskId, turn.ref.channelId))
        ? null
        : cancelNotHonoredText(agent.name);
    }
    refusal = result.text;
  } catch (err) {
    if (!(err instanceof InvalidEndpointError)) throw err;
    refusal = `The agent *${agent.name}* could not be reached because its endpoint was rejected by the security policy: ${err.message}. Please contact the agent developer to resolve this.`;
  }
  // Nothing to say of a task that was stopped meanwhile.
  return (await markAgentTaskCanceled(token)) ? refusal : null;
}

/**
 * One message, sent to every agent it wakes. One instance per event.
 *
 * An agent that already has a task open in the message's thread is sent the
 * message onto that task: it joins the conversation the task is having, and gets
 * no row and no deadline of its own. Only an agent with none, or one that refuses
 * the join, starts a task here. Joins go first, so a refused one still has its
 * task recorded before any task is sent.
 *
 * Every agent accepts the turn and answers later, through the push callback, so
 * nothing here waits on a model.
 *
 * Steps: `route` → per joining agent `wake` + `join` (+ `repark`) → one
 * `record-tasks` → per starting agent `dispatch` (+ `notice`) → `settle`.
 */
export class MessageWorkflow extends WorkflowEntrypoint<
  GateEnv,
  MessageWorkflowParams
> {
  async run(event: WorkflowEvent<MessageWorkflowParams>, step: WorkflowStep) {
    const { turn, targets, shown } = event.payload;
    const notice = (agentName: string, text: string) =>
      step
        .do(`notice:${agentName}`, () => adapter().notify(turn.ref, text))
        .catch((err: unknown) => {
          console.error("[message] failed to post a notice", {
            agent: agentName,
            err: err instanceof Error ? err.message : String(err)
          });
        });

    const open = await step.do("route", () => openTasksFor(turn, targets));
    const starting: ResolvedTarget[] = [];
    for (const [i, target] of targets.entries()) {
      const task = open[i];
      if (
        !task ||
        (await this.#join(step, turn, target, task, notice)) === "refused"
      ) {
        starting.push(target);
      }
    }

    if (starting.length > 0) {
      const recorded = await step.do("record-tasks", async () => {
        if (!shown) await showWorking(turn.ref);
        return recordTasks(turn, starting);
      });
      await Promise.all(
        starting.map(async (target, i) => {
          const { name } = target.agent;
          const task = recorded[i];
          let text: string | null;
          if ("refused" in task) {
            text = task.refused;
          } else {
            try {
              text = await step.do(`dispatch:${name}`, () =>
                sendTask(turn, target, task.token)
              );
            } catch (err) {
              console.error("[message] agent dispatch failed", {
                agent: name,
                err
              });
              // One that was stopped meanwhile, or whose accept was lost and
              // which has finished, is not one that couldn't be reached.
              const ended = await step.do(
                `end-task:${name}`,
                async () => (await markAgentTaskCanceled(task.token)) !== null
              );
              text = ended ? unreachableText(name, err) : null;
            }
          }
          if (text) await notice(name, text);
        })
      );
    } else if (!shown) {
      return;
    }
    await step.do("settle", () => settleMessage(turn.ref));
  }

  /**
   * Send the message onto an agent's open task. A parked task is woken first, so
   * the turn's first callbacks find it working, and parked again if the message
   * is not taken. One whose retries ran out may have been taken or not: the
   * conversation is told, and no task is started with it, which could run it twice.
   */
  async #join(
    step: WorkflowStep,
    turn: InboundTurn,
    target: ResolvedTarget,
    task: OpenTask,
    notice: (agentName: string, text: string) => Promise<void>
  ): Promise<JoinOutcome | "undelivered"> {
    const { agent } = target;
    const woke = await step.do(`wake:${agent.name}`, () =>
      resumeFromInput(task.token)
    );
    let outcome: JoinOutcome | "undelivered";
    try {
      outcome = await step.do(`join:${agent.name}`, async () => {
        try {
          return await joinAgentTask(agent, task, payloadFor(turn, target));
        } catch (err) {
          // Refused, so a task starts, whose dispatch says why in the thread.
          if (err instanceof InvalidEndpointError) return "refused";
          throw err;
        }
      });
    } catch (err) {
      outcome = "undelivered";
      await notice(agent.name, unreachableText(agent.name, err));
    }
    if (outcome !== "joined" && woke) {
      await step.do(`repark:${agent.name}`, () => suspendForInput(task.token));
    }
    return outcome;
  }
}
