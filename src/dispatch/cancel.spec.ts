import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Task, TaskState } from "@a2a-js/sdk";
import { cancelTaskRow } from "./cancel.js";
import {
  completeAgentTask,
  createAgentTask,
  getAgentTaskByToken,
  suspendForInput,
  type AgentTaskRow
} from "../storage/agent-tasks.js";
import { registerAgent } from "../storage/agents.js";
import {
  createHitlForm,
  getHitlForm,
  setHitlFormPromptMessageId
} from "../storage/hitl-forms.js";
import {
  recordVerifiedOrigin,
  setAllowedRemoteAgentDomains
} from "../storage/configs.js";
import {
  installTestAdapter,
  registrySql,
  useStorageReset,
  type TestAdapter
} from "../testing/index.js";
import { makeTask } from "../../test/helpers/a2a.js";
import { choiceForm } from "../../test/helpers/hitl.js";

/**
 * What stopping one task leaves in the ledger, for each answer the agent can
 * give, and that the prompt a task has open is closed with it. The conformance
 * spec has that for a prompt the agent really asked.
 */

useStorageReset();

const AGENT = {
  name: "alpha",
  kind: "remote",
  a2aEndpoint: "https://agent.example.com/a2a",
  tenantId: "main"
} as const;

let adapter: TestAdapter;

beforeEach(async () => {
  adapter = installTestAdapter();
  await recordVerifiedOrigin("https://gate.test");
  await setAllowedRemoteAgentDomains(["agent.example.com"]);
  await registerAgent({ ...AGENT, notifyOn: "mention" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** `CancelTask` returns the Task itself, as protobuf-JSON on the wire. */
const CANCELED = {
  result: Task.toJSON(
    makeTask({ id: "task-9", state: TaskState.TASK_STATE_CANCELED })
  )
};

type Answer =
  { result: unknown } | { error: { code: number; message: string } };

/** The agent, answering every JSON-RPC call with what `answer` returns. */
function stubAgent(answer: () => Answer | Promise<Answer>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const { id } = (await request.json()) as { id?: unknown };
      return Response.json({ jsonrpc: "2.0", id, ...(await answer()) });
    })
  );
}

/** Record a pending task of alpha's; `taskId` is null until its accept returns. */
async function seedTask(
  token: string,
  taskId: string | null
): Promise<AgentTaskRow> {
  await createAgentTask({
    token,
    taskId,
    agentName: "alpha",
    channelId: "C1",
    messageId: "1.1",
    replyThreadId: null,
    threadKey: "1.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "ctx-1"
  });
  return (await getAgentTaskByToken(token))!;
}

/** Show a prompt that task `token` has open, and park the task on it. */
async function seedPrompt(token: string, requestId: string): Promise<void> {
  await createHitlForm({
    requestId,
    token,
    taskId: "task-9",
    contextId: "ctx-1",
    agentName: "alpha",
    channelId: "C1",
    replyThreadId: null,
    request: choiceForm(requestId),
    deadlineAt: Math.floor(Date.now() / 1000) + 600
  });
  await setHitlFormPromptMessageId(requestId, "1.5");
  await suspendForInput(token);
}

/** What each shown prompt was changed to, oldest first. */
const promptStates = () =>
  adapter.calls
    .filter(({ method }) => method === "updateHumanPrompt")
    .map(({ args }) => args[1]);

/** A person's stop: the origin for every case that isn't about the timeout. */
const USER_ORIGIN = { reason: "user", actorUserId: "U1" } as const;

describe("cancelTaskRow", () => {
  it("cancels a task with a known taskId and terminalizes the ledger row", async () => {
    stubAgent(() => CANCELED);
    const row = await seedTask("tok-1", "task-9");

    const res = await cancelTaskRow(row, USER_ORIGIN);

    expect(res).toEqual({ agentName: "alpha", honored: true });
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("canceled");
  });

  it("terminalizes the row before the agent is asked to stop", async () => {
    // The call goes to the agent being stopped, which decides how long it takes
    // to answer. A row still `pending` while it waits would let that agent's
    // reply through the notification boundary, so the stop is recorded first.
    let statusWhenAsked: string | undefined;
    stubAgent(async () => {
      statusWhenAsked = (await getAgentTaskByToken("tok-1"))?.status;
      return CANCELED;
    });
    const row = await seedTask("tok-1", "task-9");

    const res = await cancelTaskRow(row, USER_ORIGIN);

    expect(res).toEqual({ agentName: "alpha", honored: true });
    expect(statusWhenAsked).toBe("canceled");
  });

  it("ends a task its agent has yet to accept, asking the agent nothing", async () => {
    const fetchSpy = vi.fn(async () => new Response("nope", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    const row = await seedTask("tok-1", null);
    // It can still have asked a question by then.
    await seedPrompt("tok-1", "req-1");

    const res = await cancelTaskRow(row, USER_ORIGIN);

    // Nothing to ask with: the dispatch asks, once its accept names the task.
    expect(res).toEqual({ agentName: "alpha", honored: true });
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("canceled");
    expect((await getHitlForm("req-1"))?.status).toBe("canceled");
    expect(promptStates()).toEqual(["canceled"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("asks the agent to stop even when its prompts could not be closed", async () => {
    let asked = 0;
    stubAgent(() => {
      asked += 1;
      return CANCELED;
    });
    const row = await seedTask("tok-1", "task-9");
    await seedPrompt("tok-1", "req-1");

    await registrySql("ALTER TABLE da_hitl_forms RENAME TO hitl_forms_away");
    try {
      // Thrown, so the step that called it tries again.
      await expect(cancelTaskRow(row, USER_ORIGIN)).rejects.toThrow();
    } finally {
      await registrySql("ALTER TABLE hitl_forms_away RENAME TO da_hitl_forms");
    }
    expect(asked).toBe(1);

    await cancelTaskRow(row, USER_ORIGIN);
    expect((await getHitlForm("req-1"))?.status).toBe("canceled");
    expect(promptStates()).toEqual(["canceled"]);
  });

  it("carries on with a task it has ended, when it is called again", async () => {
    // What a retried step does, the first attempt having failed past the write.
    let asked = 0;
    stubAgent(() => {
      asked += 1;
      return CANCELED;
    });
    const row = await seedTask("tok-1", "task-9");

    await cancelTaskRow(row, USER_ORIGIN);
    const again = await cancelTaskRow(row, USER_ORIGIN);

    expect(again).toEqual({ agentName: "alpha", honored: true });
    expect(asked).toBe(2);
  });

  it("leaves a task that finished first as it is", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const row = await seedTask("tok-1", "task-9");
    await completeAgentTask("tok-1");

    expect(await cancelTaskRow(row, USER_ORIGIN)).toBeNull();
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("completed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("terminalizes even when the agent refuses to cancel (unsupported)", async () => {
    stubAgent(() => ({ error: { code: -32004, message: "unsupported" } }));
    const row = await seedTask("tok-1", "task-9");

    const res = await cancelTaskRow(row, USER_ORIGIN);

    expect(res).toEqual({ agentName: "alpha", honored: false });
    // The agent may run on, but the stop stands: the row is terminal and the
    // reply it still produces is dropped at the notification boundary.
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("canceled");
  });

  it("terminalizes even when the cancel attempt fails (error)", async () => {
    stubAgent(() => ({ error: { code: -32603, message: "boom" } }));
    const row = await seedTask("tok-1", "task-9");

    const res = await cancelTaskRow(row, USER_ORIGIN);

    expect(res).toEqual({ agentName: "alpha", honored: false });
    // A failed attempt doesn't reprieve the task: the user asked for it to stop,
    // so the row goes terminal and any late callback is dropped.
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("canceled");
  });

  it("treats a task the agent says is already over as stopped", async () => {
    stubAgent(() => ({ error: { code: -32002, message: "not cancelable" } }));
    const row = await seedTask("tok-1", "task-9");

    const res = await cancelTaskRow(row, USER_ORIGIN);

    expect(res).toEqual({ agentName: "alpha", honored: true });
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("canceled");
  });

  it("records the same canceled status when the gate times the task out", async () => {
    stubAgent(() => CANCELED);
    const row = await seedTask("tok-1", "task-9");

    const res = await cancelTaskRow(row, {
      reason: "task-timeout",
      actorUserId: null
    });

    // One terminal state for both triggers: which one fired lives in the log
    // line, since the actor is not a column.
    expect(res).toEqual({ agentName: "alpha", honored: true });
    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("canceled");
  });
});
