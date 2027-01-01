import { introspectWorkflow } from "cloudflare:test";
import { vi } from "vitest";
import { buildDispatchId } from "../../src/dispatch/dispatch.js";
import {
  getAgentTaskByToken,
  type AgentTaskRow
} from "../../src/storage/agent-tasks.js";
import { registerAgent, attachAgentChannel } from "../../src/storage/agents.js";
import { setAllowedRemoteAgentDomains } from "../../src/storage/configs.js";
import {
  accepts,
  agentEndpoint,
  cancels,
  type AgentAnswer,
  type AgentRequest
} from "../../src/testing/index.js";
import type { InboundTurn } from "../../src/turns/types.js";
import type { TestAdapter } from "./adapter.js";
import { testEnv } from "./env.js";

/** What the specs of a turn's life share: agents that answer, and a message. */

export const CHANNEL = "C1";

export interface StubbedAgents {
  /** Every call, oldest first. An agent's tenant is its name here. */
  calls: AgentRequest[];
  /** Answers a message that starts a task. Its default accepts it. */
  onSend: (call: AgentRequest) => AgentAnswer | Promise<AgentAnswer>;
  /** Answers a message sent onto an open task. Its default takes it. */
  onJoin: (call: AgentRequest) => AgentAnswer | Promise<AgentAnswer>;
  /** Answers a stop. Its default takes it. */
  onCancel: (call: AgentRequest) => AgentAnswer | Promise<AgentAnswer>;
}

/** Stand in for every registered agent, on `fetch`. */
export function stubAgents(): StubbedAgents {
  const agents: StubbedAgents = {
    calls: [],
    onSend: ({ tenant }) => accepts(`task-${tenant}`),
    onJoin: ({ message }) => accepts(message.taskId),
    onCancel: ({ tenant }) => cancels(`task-${tenant}`)
  };
  vi.stubGlobal(
    "fetch",
    agentEndpoint(agents.calls, (call) => {
      if (call.method === "CancelTask") return agents.onCancel(call);
      return call.message.taskId ? agents.onJoin(call) : agents.onSend(call);
    })
  );
  return agents;
}

/** Register agents that every message in {@link CHANNEL} wakes. */
export async function registerWoken(
  names: string[],
  taskDeadlineSeconds?: number
): Promise<void> {
  await setAllowedRemoteAgentDomains(["agent.example.com"]);
  for (const name of names) {
    await registerAgent({
      name,
      kind: "remote",
      a2aEndpoint: "https://agent.example.com/a2a",
      tenantId: name,
      notifyOn: "channel_messages",
      taskDeadlineSeconds
    });
    await attachAgentChannel({ agentName: name, channelId: CHANNEL });
  }
}

/** A message in {@link CHANNEL}: at its top level, or in `threadKey`'s thread. */
export function turnOf(messageId: string, threadKey?: string): InboundTurn {
  return {
    eventId: `Ev-${messageId.replace(".", "-")}`,
    ref: {
      channelId: CHANNEL,
      threadKey: threadKey ?? messageId,
      replyThreadId: threadKey ?? null,
      messageId
    },
    direct: false,
    text: `the words of ${messageId}`,
    author: { id: "U1", displayName: "Ada" },
    at: "2026-01-01T00:00:00.000Z",
    startedBy: "U1"
  };
}

/** The row of the task `turn` started with an agent, if it started one. */
export async function taskOf(
  turn: InboundTurn,
  name: string,
  kind: "remote" | "local" = "remote"
): Promise<AgentTaskRow | null> {
  return getAgentTaskByToken(
    await buildDispatchId(turn.eventId, { kind, name })
  );
}

/** What the conversation was told in the gate's voice, oldest first. */
export const noticesOf = (adapter: TestAdapter): string[] =>
  adapter.calls
    .filter(({ method }) => method === "notify")
    .map(({ args }) => args[1] as string);

const SHOWN = ["workStarted", "workEnded", "messageJoined"];

/** What was shown on messages, oldest first: `workStarted 1.1`. */
export const shownOn = (adapter: TestAdapter): string[] =>
  adapter.calls
    .filter(({ method }) => SHOWN.includes(method))
    .map(
      ({ method, args }) =>
        `${method} ${(args[0] as { messageId: string }).messageId}`
    );

/** Watch both Workflows, to wait for the instances a case starts. */
export async function watchWorkflows() {
  const messages = await introspectWorkflow(testEnv.MESSAGE_WORKFLOW);
  const stops = await introspectWorkflow(testEnv.CANCEL_WORKFLOW);
  const finished =
    (introspector: typeof messages) =>
    async (count: number): Promise<void> => {
      await vi.waitFor(
        async () => {
          if ((await introspector.get()).length < count) {
            throw new Error(`fewer than ${count} instances started`);
          }
        },
        { timeout: 5_000 }
      );
      for (const instance of await introspector.get()) {
        await instance.waitForStatus("complete");
      }
    };
  return {
    messages,
    stops,
    messagesDone: finished(messages),
    stopsDone: finished(stops),
    async [Symbol.asyncDispose]() {
      await messages.dispose();
      await stops.dispose();
    }
  };
}
