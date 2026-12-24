import { introspectWorkflow } from "cloudflare:test";
import { SendMessageResponse, Task, TaskState } from "@a2a-js/sdk";
import { vi } from "vitest";
import { buildDispatchId } from "../../src/dispatch/dispatch.js";
import {
  getAgentTaskByToken,
  type AgentTaskRow
} from "../../src/storage/agent-tasks.js";
import { registerAgent, attachAgentChannel } from "../../src/storage/agents.js";
import {
  recordVerifiedOrigin,
  setAllowedRemoteAgentDomains
} from "../../src/storage/configs.js";
import type { TestAdapter } from "../../src/testing/index.js";
import type { InboundTurn } from "../../src/turns/types.js";
import { agentMessage, makeTask } from "./a2a.js";
import { testEnv } from "./env.js";

/** What the specs of a turn's life share: agents that answer, and a message. */

export const CHANNEL = "C1";

/** One JSON-RPC call an agent was sent. */
export interface AgentCall {
  /** The agent's tenant, which is its name here. */
  agent: string;
  method: string;
  message?: {
    messageId?: string;
    taskId?: string;
    contextId?: string;
    parts?: unknown[];
  };
  /** The push token its callbacks have to carry. */
  token?: string;
}

type RpcAnswer =
  { result: unknown } | { error: { code: number; message: string } };

export const accepted = (taskId: string): RpcAnswer => ({
  result: SendMessageResponse.toJSON({
    payload: {
      $case: "task",
      value: makeTask({ id: taskId, state: TaskState.TASK_STATE_SUBMITTED })
    }
  })
});

/** An answer that is no task, which breaks the contract. */
export const repliedAtOnce: RpcAnswer = {
  result: SendMessageResponse.toJSON({
    payload: { $case: "message", value: agentMessage("a reply, at once") }
  })
};

export const refused = (code: number): RpcAnswer => ({
  error: { code, message: "refused" }
});

export interface StubbedAgents {
  /** Every call, oldest first. */
  calls: AgentCall[];
  /** Answers a message that starts a task. Its default accepts it. */
  onSend: (call: AgentCall) => RpcAnswer | Promise<RpcAnswer>;
  /** Answers a message sent onto an open task. Its default takes it. */
  onJoin: (call: AgentCall) => RpcAnswer | Promise<RpcAnswer>;
  /** Answers a stop. Its default takes it. */
  onCancel: (call: AgentCall) => RpcAnswer | Promise<RpcAnswer>;
}

/** Stand in for every registered agent, on `fetch`. */
export function stubAgents(): StubbedAgents {
  const agents: StubbedAgents = {
    calls: [],
    onSend: ({ agent }) => accepted(`task-${agent}`),
    onJoin: ({ message }) => accepted(message?.taskId ?? ""),
    onCancel: ({ agent }) => ({
      result: Task.toJSON(
        makeTask({
          id: `task-${agent}`,
          state: TaskState.TASK_STATE_CANCELED
        })
      )
    })
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const { id, method, params } = (await request.json()) as {
        id?: unknown;
        method: string;
        params: {
          tenant: string;
          message?: AgentCall["message"];
          configuration?: { taskPushNotificationConfig?: { token?: string } };
        };
      };
      const call: AgentCall = {
        agent: params.tenant,
        method,
        message: params.message,
        token: params.configuration?.taskPushNotificationConfig?.token
      };
      agents.calls.push(call);
      const answer =
        method === "CancelTask"
          ? agents.onCancel
          : params.message?.taskId
            ? agents.onJoin
            : agents.onSend;
      return Response.json({ jsonrpc: "2.0", id, ...(await answer(call)) });
    })
  );
  return agents;
}

/** Register agents that every message in {@link CHANNEL} wakes. */
export async function registerWoken(
  names: string[],
  taskDeadlineSeconds?: number
): Promise<void> {
  await recordVerifiedOrigin("https://gate.test");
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

/** What was shown on messages, oldest first: `workStarted 1.1`. */
export const shownOn = (adapter: TestAdapter): string[] =>
  adapter.calls
    .filter(({ method }) => method === "workStarted" || method === "workEnded")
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
