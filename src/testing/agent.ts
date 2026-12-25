import { Message, SendMessageResponse, Task, TaskState } from "@a2a-js/sdk";
import { agentMessage, makeTask } from "./a2a.js";

/** One A2A request an agent was sent, its message decoded as the gate typed it. */
export interface AgentRequest {
  url: string;
  method: string | undefined;
  authorization: string | null;
  /** Which agent at the endpoint it addressed (A2A §8.3.2). */
  tenant: string | undefined;
  message: Message;
  /** Where the callback goes, and the token it carries. */
  push: { url?: string; token?: string } | undefined;
}

/** What the agent answers one with: a JSON-RPC result, or an error. */
export type AgentAnswer =
  { result: unknown } | { error: { code: number; message: string } };

/** The accept-first ack: the Task, whose reply is pushed later. */
export function accepts(id = "task-1"): AgentAnswer {
  const value = makeTask({ id, state: TaskState.TASK_STATE_SUBMITTED });
  return {
    result: SendMessageResponse.toJSON({ payload: { $case: "task", value } })
  };
}

/** A message where a Task was due, which breaks the async contract. */
export function repliesInline(text = "sync reply"): AgentAnswer {
  const value = agentMessage(text);
  return {
    result: SendMessageResponse.toJSON({ payload: { $case: "message", value } })
  };
}

/** `CancelTask` answers with the Task itself, not a payload envelope. */
export function cancels(id = "task-1"): AgentAnswer {
  return {
    result: Task.toJSON(makeTask({ id, state: TaskState.TASK_STATE_CANCELED }))
  };
}

/** A verdict: the agent understood the request and said no. */
export function refuses(code: number, message = "refused"): AgentAnswer {
  return { error: { code, message } };
}

/**
 * An agent's endpoint, as the `fetch` a spec stubs or an adapter's `transport`
 * returns: records each request into `requests` and answers it with `answer`,
 * by default accepting a send and canceling a cancel. A throw from `answer` is
 * a transport failure. It takes a call and nothing else: a gate reads an agent's
 * card when it is registered, never when it is called.
 */
export function agentEndpoint(
  requests: AgentRequest[] = [],
  answer: (request: AgentRequest) => AgentAnswer | Promise<AgentAnswer> = (
    request
  ) => (request.method === "CancelTask" ? cancels() : accepts())
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const http = input instanceof Request ? input : new Request(input, init);
    if (http.method !== "POST") {
      throw new Error(`agentEndpoint: ${http.method} ${http.url} is no call`);
    }
    const { id, method, params } = (await http.json()) as {
      id?: unknown;
      method?: string;
      params?: {
        message?: unknown;
        tenant?: string;
        configuration?: { taskPushNotificationConfig?: AgentRequest["push"] };
      };
    };
    const request = {
      url: http.url,
      method,
      authorization: http.headers.get("authorization"),
      tenant: params?.tenant,
      message: Message.fromJSON(params?.message ?? {}),
      push: params?.configuration?.taskPushNotificationConfig
    };
    requests.push(request);
    return Response.json({ jsonrpc: "2.0", id, ...(await answer(request)) });
  }) as typeof fetch;
}
