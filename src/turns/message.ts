import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { sanitizeAgentReply } from "../a2a/client.js";
import { InvalidEndpointError } from "../a2a/endpoint.js";
import type { GateEnv } from "../contract/env.js";
import { cancelNotHonoredText } from "../dispatch/cancel.js";
import {
  BuiltinUnavailableError,
  cancelAgentTask,
  dispatchToAgent,
  joinAgentTask,
  type DispatchPayload,
  type JoinOutcome
} from "../dispatch/dispatch.js";
import { settleMessage, showWorking } from "../dispatch/ledger.js";
import type { ResolvedTarget } from "../routing/resolve.js";
import {
  createAgentTask,
  findOrCreateAgentTask,
  getAgentTaskByToken,
  isMessageStopped,
  isTerminalTaskStatus,
  markAgentTaskCanceled,
  resumeFromInput,
  suspendForInput,
  updateAgentTaskTaskId,
  type AgentTaskRow,
  type CreateAgentTaskInput
} from "../storage/agent-tasks.js";
import { adapter } from "../worker/install.js";
import { taskFor } from "./task.js";
import type { RoutedTurn, MessageWorkflowParams } from "./types.js";

/** Tell the conversation something, once per agent. A failure is only logged. */
type Notice = (text: string, agentName?: string) => Promise<void>;

type OpenTask = Pick<AgentTaskRow, "token" | "taskId" | "contextId">;

/**
 * How long a message waits for a task in its thread to finish being accepted:
 * past one dispatch attempt's accept timeout (`ACCEPT_TIMEOUT_MS` in
 * `src/a2a/client.ts`), with room to spare.
 */
const ACCEPT_WAIT_MS = 45_000;
const ACCEPT_POLL_MS = 500;

/** What the message comes to for one of the agents it wakes. */
type Route =
  /** It starts this task, which is recorded. */
  | { kind: "start"; token: string }
  /** It goes onto a task the agent has open. */
  | { kind: "join"; task: OpenTask }
  /** No agent can be given it, for the reason the conversation is told. */
  | { kind: "refused"; text: string }
  /** Nothing: the message was stopped, or the agent unregistered. */
  | { kind: "none" };

const startOf = (row: AgentTaskRow | null): Route =>
  row ? { kind: "start", token: row.token } : { kind: "none" };

/**
 * Find the task a message is for, or record the one it starts, which sets the
 * task's clock going. One still waiting on its accept (no task id yet) is waited
 * for, bounded, so two quick messages do not start two tasks; past the bound the
 * message starts its own.
 *
 * A built-in nothing serves in this channel gets no row, and the reason in its
 * place: that is one agent's failure, and a final one.
 */
async function routeTo(
  { turn, receivedAt }: MessageWorkflowParams,
  target: ResolvedTarget
): Promise<Route> {
  const { agent } = target;
  let task: CreateAgentTaskInput;
  try {
    task = await taskFor(turn, target);
  } catch (err) {
    if (!(err instanceof BuiltinUnavailableError)) throw err;
    console.error("[message] built-in agent unavailable", {
      agent: agent.name,
      err: err.message
    });
    return {
      kind: "refused",
      text: `The agent *${agent.name}* could not be reached because this gate does not host it. Please contact the gate administrator.`
    };
  }
  const deadline = Date.now() + ACCEPT_WAIT_MS;
  for (;;) {
    const row = await findOrCreateAgentTask(task, receivedAt);
    if (!row || row.token === task.token) return startOf(row);
    if (row.taskId) {
      const { token, taskId, contextId } = row;
      return { kind: "join", task: { token, taskId, contextId } };
    }
    if (Date.now() >= deadline) {
      return startOf(await createAgentTask(task, receivedAt));
    }
    await scheduler.wait(ACCEPT_POLL_MS);
  }
}

function payloadFor(turn: RoutedTurn, target: ResolvedTarget): DispatchPayload {
  return {
    eventId: turn.eventId,
    text: turn.text,
    ref: turn.ref,
    channelName: target.channelName,
    author: turn.author,
    at: turn.at
  };
}

/** The error can be words of the agent's own, so it is sanitized as a reply is. */
function unreachableText(agentName: string, err: unknown): string {
  const reason = (err instanceof Error ? err.message : String(err))
    .replace(/\s+/g, " ")
    .trim();
  const shown = sanitizeAgentReply(
    reason.length <= 240 ? reason : `${reason.slice(0, 237)}...`
  );
  return (
    "This agent couldn't be reached after several attempts. It may be down or " +
    `misconfigured, please contact the agent developer. (Agent: *${agentName}*.)` +
    (shown ? ` Last error: ${shown}` : "")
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
  turn: RoutedTurn,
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
 * An agent that already has a task open in the message's thread, or is at work on
 * one in the session the message would go to, is sent the message onto that task:
 * it joins the conversation the task is having, and gets no row and no deadline
 * of its own. Only an agent with no such task, or one that refuses the join,
 * starts a task here. `route` records those with none all at once, so a fast
 * answer never finds a sibling missing. A message every agent took onto an open
 * task shows no work, so it is confirmed instead.
 *
 * Every agent accepts the turn and answers later, through the push callback, so
 * nothing here waits on a model.
 *
 * Steps: `route` → per joining agent `wake` + `join` (+ `repark`), and
 * `record-task` once refused → per starting agent `dispatch` (+ `end-task`) →
 * `settle` → `confirm-join` once every agent has joined, with a `notice` wherever
 * the conversation is told something.
 */
export class MessageWorkflow extends WorkflowEntrypoint<
  GateEnv,
  MessageWorkflowParams
> {
  async run(event: WorkflowEvent<MessageWorkflowParams>, step: WorkflowStep) {
    const { turn, receivedAt, targets, shown } = event.payload;
    const notice: Notice = (text, agentName) =>
      step
        .do(agentName ? `notice:${agentName}` : "notice", () =>
          adapter().notify(turn.ref, text)
        )
        .catch((err: unknown) => {
          console.error("[message] failed to post a notice", {
            agent: agentName,
            err: err instanceof Error ? err.message : String(err)
          });
        });

    const { routes, stopped } = await step.do("route", async () => {
      const routes = await Promise.all(
        targets.map((target) => routeTo(event.payload, target))
      );
      const starts = routes.some(({ kind }) => kind === "start");
      if (starts && !shown) await showWorking(turn.ref);
      return {
        routes,
        // One that had started a task by then is told of by its CancelWorkflow.
        stopped: !starts && (await isMessageStopped(turn.ref, receivedAt))
      };
    });
    if (stopped) await notice("🛑 Stopped.");

    let started = routes.some(({ kind }) => kind === "start");
    let joined = 0;
    const carried = await Promise.allSettled(
      targets.map(async (target, i) => {
        const { name } = target.agent;
        let route = routes[i];
        if (route.kind === "join") {
          const { task } = route;
          const outcome = await this.#join(step, turn, target, task, notice);
          if (outcome === "joined") joined += 1;
          if (outcome !== "refused") return;
          route = await step.do(`record-task:${name}`, async () => {
            const own = startOf(
              await createAgentTask(await taskFor(turn, target), receivedAt)
            );
            if (own.kind === "start") await showWorking(turn.ref);
            return own;
          });
          started ||= route.kind === "start";
        }
        const text =
          route.kind === "refused"
            ? route.text
            : route.kind === "start"
              ? await this.#dispatch(step, turn, target, route.token)
              : null;
        if (text) await notice(text, name);
      })
    );
    if (shown || started) {
      await step.do("settle", () => settleMessage(turn.ref));
    }
    if (joined === targets.length) await this.#confirmJoin(step, turn);
    // Each agent has had its turn by now, whatever became of the others.
    for (const each of carried) {
      if (each.status === "rejected") throw each.reason;
    }
  }

  /**
   * Confirm a message every agent took onto an open task. Best-effort, as showing
   * work is: the agents have it either way, so what is left of a failure once the
   * step's retries run out is logged.
   */
  async #confirmJoin(step: WorkflowStep, { ref }: RoutedTurn): Promise<void> {
    const { channelId, messageId } = ref;
    try {
      await step.do("confirm-join", async () => {
        await adapter().messageJoined?.({ channelId, messageId });
      });
    } catch (err) {
      console.error("[message] could not confirm a joined message", {
        channelId,
        messageId,
        err: err instanceof Error ? err.message : String(err)
      });
    }
  }

  /** Send a recorded task. Returns what the conversation should be told, if anything. */
  async #dispatch(
    step: WorkflowStep,
    turn: RoutedTurn,
    target: ResolvedTarget,
    token: string
  ): Promise<string | null> {
    const { name } = target.agent;
    try {
      return await step.do(`dispatch:${name}`, () =>
        sendTask(turn, target, token)
      );
    } catch (err) {
      console.error("[message] agent dispatch failed", { agent: name, err });
      // One that was stopped meanwhile, or whose accept was lost and which has
      // finished, is not one that couldn't be reached.
      const ended = await step.do(
        `end-task:${name}`,
        async () => (await markAgentTaskCanceled(token)) !== null
      );
      return ended ? unreachableText(name, err) : null;
    }
  }

  /**
   * Send the message onto an agent's open task. A parked task is woken first, so
   * the turn's first callbacks find it working, and parked again if the message
   * is not taken. One whose retries ran out may have been taken or not: the
   * conversation is told, and no task is started with it, which could run it twice.
   *
   * The task may have ended since it was routed to, and an agent that a stop has
   * not reached yet would still take the message, to answer it on a task whose
   * replies are dropped. So each attempt asks first.
   */
  async #join(
    step: WorkflowStep,
    turn: RoutedTurn,
    target: ResolvedTarget,
    task: OpenTask,
    notice: Notice
  ): Promise<JoinOutcome | "undelivered"> {
    const { agent } = target;
    const woke = await step.do(`wake:${agent.name}`, () =>
      resumeFromInput(task.token)
    );
    let outcome: JoinOutcome | "undelivered";
    try {
      outcome = await step.do(`join:${agent.name}`, async () => {
        const row = await getAgentTaskByToken(task.token);
        if (!row || isTerminalTaskStatus(row.status)) return "refused";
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
      await notice(unreachableText(agent.name, err), agent.name);
    }
    if (outcome !== "joined" && woke) {
      await step.do(`repark:${agent.name}`, () => suspendForInput(task.token));
    }
    return outcome;
  }
}
