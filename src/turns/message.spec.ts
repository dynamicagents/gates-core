import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { partsText } from "../a2a/parts.js";
import { BUILTIN_AGENTS } from "../../test/helpers/builtins.js";
import { testEnv as env } from "../../test/helpers/env.js";
import {
  CHANNEL,
  noticesOf,
  registerWoken,
  shownOn,
  stubAgents,
  taskOf,
  turnOf,
  watchWorkflows,
  type StubbedAgents
} from "../../test/helpers/turns.js";
import { settleMessage } from "../dispatch/ledger.js";
import { resolveTargets } from "../routing/resolve.js";
import * as agentTasks from "../storage/agent-tasks.js";
import {
  completeAgentTask,
  getAgentTaskByToken,
  markAgentTaskCanceled,
  suspendForInput
} from "../storage/agent-tasks.js";
import {
  attachAgentChannel,
  getAgent,
  unregisterAgent,
  updateAgent
} from "../storage/agents.js";
import { saveChannelNames } from "../storage/channels.js";
import { setAllowedRemoteAgentDomains } from "../storage/configs.js";
import {
  __resetGateForTests,
  accepts,
  type AgentRequest,
  refuses,
  repliesInline,
  useStorageReset
} from "../testing/index.js";
import {
  installTestAdapter,
  type TestAdapter
} from "../../test/helpers/adapter.js";
import { receiveTurn } from "./receive.js";
import type { MessageWorkflowParams } from "./types.js";

/**
 * One message, from the adapter handing it over to every agent it wakes having
 * its task: through `receiveTurn` and the Workflow it starts, for real.
 */

useStorageReset();

let adapter: TestAdapter;
let agents: StubbedAgents;

beforeEach(async () => {
  adapter = installTestAdapter({ builtins: { agents: BUILTIN_AGENTS } });
  agents = stubAgents();
  await registerWoken(["alpha"]);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const words = (call: AgentRequest) => partsText(call.message.parts);

describe("a message", () => {
  it("starts a task with each agent it wakes, and shows them working", async () => {
    await registerWoken(["beta"]);
    await using flows = await watchWorkflows();
    const turn = turnOf("1.1");

    await receiveTurn(turn);
    await flows.messagesDone(1);

    expect(await taskOf(turn, "alpha")).toMatchObject({
      status: "pending",
      taskId: "task-alpha",
      channelId: CHANNEL,
      messageId: "1.1",
      replyThreadId: null,
      threadKey: "1.1",
      eventId: turn.eventId,
      startedBy: "U1"
    });
    expect((await taskOf(turn, "beta"))?.taskId).toBe("task-beta");
    // Its callbacks carry the token of its own row.
    const sent = agents.calls.find(({ tenant }) => tenant === "alpha");
    expect(sent?.push?.token).toBe((await taskOf(turn, "alpha"))?.token);
    expect(shownOn(adapter)).toEqual(["workStarted 1.1"]);
    expect(noticesOf(adapter)).toEqual([]);
  });

  it("wakes nobody in a channel with no agent, and shows nothing", async () => {
    await using flows = await watchWorkflows();
    const turn = turnOf("1.1");

    await receiveTurn({ ...turn, ref: { ...turn.ref, channelId: "C_EMPTY" } });

    expect(await flows.messages.get()).toEqual([]);
    expect(adapter.calls).toEqual([]);
  });

  it("wakes a built-in alone where it is direct, and not in a channel", async () => {
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockResolvedValue({} as WorkflowInstance);

    await receiveTurn(turnOf("1.1"));
    await receiveTurn({ ...turnOf("1.2"), direct: true });

    // Alpha is attached to the channel, and still sleeps where it is direct.
    // Direct is not the admin channel, so the admin sleeps through both.
    expect(
      create.mock.calls.map(([start]) =>
        (start?.params as MessageWorkflowParams).targets.map(
          ({ agent }) => agent.name
        )
      )
    ).toEqual([["alpha"], ["onboarding"]]);
  });

  it("wakes by the routing text, and sends the text", async () => {
    await updateAgent("alpha", { notifyOn: "mention" });
    await using flows = await watchWorkflows();

    await receiveTurn({ ...turnOf("1.1"), text: "an edit naming alpha" });
    await receiveTurn({
      ...turnOf("1.2"),
      text: "an edit",
      routingText: "alpha, look"
    });
    await receiveTurn({
      ...turnOf("1.3"),
      text: "an edit that once named alpha",
      routingText: "nobody now"
    });
    await flows.messagesDone(2);

    expect(agents.calls.map(words)).toEqual([
      expect.stringContaining("an edit naming alpha"),
      expect.stringContaining("an edit")
    ]);
    expect(words(agents.calls[1])).not.toContain("look");
  });

  it("persists the edit once and captures only the dispatch fields for both agents", async () => {
    await registerWoken(["beta"]);
    await updateAgent("alpha", { notifyOn: "mention" });
    await updateAgent("beta", { notifyOn: "mention" });
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockResolvedValue({} as WorkflowInstance);
    const text = "edited text ".repeat(350);
    const turn = {
      ...turnOf("1.1"),
      text,
      routingText: "alpha before the edit, beta after it"
    };

    await receiveTurn(turn);

    const params = create.mock.calls[0]?.[0]?.params as MessageWorkflowParams;
    expect(params.turn).not.toHaveProperty("routingText");
    expect(params.turn).not.toHaveProperty("direct");
    expect(params.targets.map(({ agent }) => agent.name).sort()).toEqual([
      "alpha",
      "beta"
    ]);
    for (const target of params.targets) {
      expect(Object.keys(target).sort()).toEqual(["agent", "channelName"]);
      expect(Object.keys(target.agent).sort()).toEqual([
        "a2aEndpoint",
        "contextScope",
        "kind",
        "name",
        "tenantId"
      ]);
    }
    expect(JSON.stringify(params).split(text)).toHaveLength(2);
  });

  it("dispatches a persisted turn from before the target projection", async () => {
    await using flows = await watchWorkflows();
    const turn = {
      ...turnOf("1.1"),
      text: "the edit",
      routingText: "the old message mentions alpha"
    };
    const agent = (await getAgent("alpha"))!;
    await env.MESSAGE_WORKFLOW.create({
      id: turn.eventId,
      params: {
        turn,
        receivedAt: Date.now(),
        shown: false,
        targets: [
          {
            kind: "agent",
            agent,
            text: turn.routingText,
            channelName: "general"
          }
        ]
      }
    });
    await flows.messagesDone(1);

    expect(agents.calls).toHaveLength(1);
    expect(words(agents.calls[0])).toContain("the edit");
    expect(words(agents.calls[0])).not.toContain("old message");
  });

  it("is handled once, however often the platform delivers it", async () => {
    await using flows = await watchWorkflows();

    await receiveTurn(turnOf("1.1"));
    await receiveTurn(turnOf("1.1"));
    await flows.messagesDone(1);

    expect(await flows.messages.get()).toHaveLength(1);
    expect(agents.calls).toHaveLength(1);
  });

  it("shows no work when it is delivered again after its work is over", async () => {
    await using flows = await watchWorkflows();
    const turn = turnOf("1.1");
    await receiveTurn(turn);
    await flows.messagesDone(1);
    const task = await taskOf(turn, "alpha");
    await completeAgentTask(task!.token);
    await settleMessage(turn.ref);

    await receiveTurn(turn);

    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workEnded 1.1"]);
  });

  it("takes an event id no Workflow instance could have", async () => {
    await using flows = await watchWorkflows();
    const turn = {
      ...turnOf("1.1"),
      eventId: `19:chat@thread/${"x".repeat(99)}`
    };

    await receiveTurn(turn);
    await receiveTurn(turn);
    await flows.messagesDone(1);

    expect(await flows.messages.get()).toHaveLength(1);
    expect((await taskOf(turn, "alpha"))?.eventId).toBe(turn.eventId);
  });

  it("tells the agent the channel's name, or its id while it has none", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(turnOf("1.1"));
    await saveChannelNames([{ channelId: CHANNEL, name: "general" }]);
    await receiveTurn(turnOf("1.2"));
    await flows.messagesDone(2);

    const channels = agents.calls.map(
      (call) => /channel="([^"]*)"/.exec(words(call))?.[1]
    );
    expect(channels.sort()).toEqual([CHANNEL, "general"]);
  });
});

describe("a message no agent gets", () => {
  it.each([
    {
      why: "breaks the contract",
      answer: repliesInline(),
      says: "required task acknowledgment"
    },
    { why: "speaks no v1.0", answer: refuses(-32009), says: "A2A v1.0" }
  ])(
    "says why, once, when its agent $why, and shows no work",
    async ({ answer, says }) => {
      agents.onSend = () => answer;
      await using flows = await watchWorkflows();
      const turn = turnOf("1.1");

      await receiveTurn(turn);
      await flows.messagesDone(1);

      // A verdict is not tried again: it would only end as "unreachable".
      expect(agents.calls).toHaveLength(1);
      expect(noticesOf(adapter)).toEqual([expect.stringContaining(says)]);
      expect((await taskOf(turn, "alpha"))?.status).toBe("canceled");
      expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workEnded 1.1"]);
    }
  );

  it("says its agent's endpoint is no longer allowed", async () => {
    await setAllowedRemoteAgentDomains(["elsewhere.example.net"]);
    await using flows = await watchWorkflows();

    await receiveTurn(turnOf("1.1"));
    await flows.messagesDone(1);

    expect(agents.calls).toEqual([]);
    expect(noticesOf(adapter)).toEqual([
      expect.stringContaining("rejected by the security policy")
    ]);
  });

  it("says its agent couldn't be reached, once every attempt has failed", async () => {
    await using flows = await watchWorkflows();
    await flows.messages.modifyAll(async (m) => {
      await m.disableRetryDelays([{ name: "dispatch:alpha" }]);
      await m.mockStepError(
        { name: "dispatch:alpha" },
        new Error("connection refused")
      );
    });
    const turn = turnOf("1.1");

    await receiveTurn(turn);
    await flows.messagesDone(1);

    expect(noticesOf(adapter)).toEqual([
      expect.stringMatching(
        /couldn't be reached.*\*alpha\*.*connection refused/
      )
    ]);
    expect((await taskOf(turn, "alpha"))?.status).toBe("canceled");
    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workEnded 1.1"]);
  });

  it("repeats an agent's error with nothing in it the platform would act on", async () => {
    await using flows = await watchWorkflows();
    await flows.messages.modifyAll((m) =>
      m.disableRetryDelays([{ name: "dispatch:alpha" }])
    );
    // Not a verdict, so it is sent again, and its words end up in the notice.
    agents.onSend = () => ({
      error: { code: -32603, message: "down, ask <!channel> or @everyone" }
    });

    await receiveTurn(turnOf("1.1"));
    await flows.messagesDone(1);

    const [notice] = noticesOf(adapter);
    expect(notice).toContain("down, ask");
    expect(notice).not.toMatch(/<!channel>|@everyone/);
  });

  it("goes on showing the work of the agents that did get it", async () => {
    await registerWoken(["beta"]);
    agents.onSend = ({ tenant }) =>
      tenant === "alpha" ? refuses(-32009) : accepts("task-beta");
    await using flows = await watchWorkflows();

    await receiveTurn(turnOf("1.1"));
    await flows.messagesDone(1);

    expect(shownOn(adapter)).toEqual(["workStarted 1.1"]);
  });

  it("says so when no Workflow could be started for it", async () => {
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockRejectedValue(new Error("workflows unavailable"));

    await receiveTurn(turnOf("1.1"));

    expect(create).toHaveBeenCalledTimes(3);
    expect(noticesOf(adapter)).toEqual([
      expect.stringContaining("didn't reach its agents")
    ]);
    expect(shownOn(adapter)).toEqual([]);
  });

  it("counts a start whose answer was lost, and says nothing", async () => {
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockRejectedValueOnce(new Error("internal error"))
      // The first attempt did start the instance.
      .mockRejectedValueOnce(new Error("instance Ev-1-1 already exists"));

    await receiveTurn(turnOf("1.1"));

    expect(create).toHaveBeenCalledTimes(2);
    expect(noticesOf(adapter)).toEqual([]);
    expect(shownOn(adapter)).toEqual(["workStarted 1.1"]);
  });

  it("is quiet about an agent unregistered since it was routed", async () => {
    await using flows = await watchWorkflows();
    const turn = turnOf("1.1");
    const targets = await resolveTargets({
      channelId: CHANNEL,
      direct: false,
      text: "hi"
    });
    await unregisterAgent("alpha");

    await env.MESSAGE_WORKFLOW.create({
      params: { turn, receivedAt: Date.now(), targets, shown: false }
    });
    await flows.messagesDone(1);

    expect(agents.calls).toEqual([]);
    expect(noticesOf(adapter)).toEqual([]);
    expect(shownOn(adapter)).toEqual([]);
  });
});

describe("a built-in nothing can serve, beside an agent that can be", () => {
  // The declared `admin` row, attached to the channel like any agent.
  beforeEach(async () => {
    await updateAgent("admin", { notifyOn: "channel_messages" });
    await attachAgentChannel({ agentName: "admin", channelId: CHANNEL });
  });

  it.each([
    {
      where: "on a gate that hosts no built-ins",
      install: () => {
        __resetGateForTests();
        adapter = installTestAdapter();
      }
    },
    // Hosted, but the admin has an identity only in the admin channel.
    { where: "outside the admin channel", install: () => {} }
  ])("keeps no task from the other $where", async ({ install }) => {
    install();
    await using flows = await watchWorkflows();
    const turn = turnOf("1.1");

    await receiveTurn(turn);
    await flows.messagesDone(1);

    expect((await taskOf(turn, "alpha"))?.taskId).toBe("task-alpha");
    expect(await taskOf(turn, "admin", "local")).toBeNull();
    expect(noticesOf(adapter)).toEqual([
      expect.stringMatching(/\*admin\*.*this gate does not host it/)
    ]);
  });
});

describe("a message in the thread of an open task", () => {
  const opening = turnOf("1.1");
  const reply = turnOf("1.2", "1.1");

  it("joins the task: none of its own, and confirmed in place of shown", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);
    // Narrowed since: a task here would now get the thread's context, but the
    // agent refuses a message whose context is not its task's.
    await updateAgent("alpha", { contextScope: "thread" });

    await receiveTurn(reply);
    await flows.messagesDone(2);

    const task = await taskOf(opening, "alpha");
    expect(agents.calls).toHaveLength(2);
    expect(agents.calls[1]).toMatchObject({
      message: { taskId: "task-alpha", contextId: task?.contextId },
      push: { token: task?.token }
    });
    expect(words(agents.calls[1])).toContain(reply.text);
    expect(await taskOf(reply, "alpha")).toBeNull();
    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "messageJoined 1.2"]);
  });

  it("is told nothing of a confirmation that fails, and has joined all the same", async () => {
    adapter.failing.add("messageJoined");
    await using flows = await watchWorkflows();
    await flows.messages.modifyAll((m) =>
      m.disableRetryDelays([{ name: "confirm-join" }])
    );
    await receiveTurn(opening);
    await flows.messagesDone(1);

    await receiveTurn(reply);
    await flows.messagesDone(2);

    expect(agents.calls[1].message.taskId).toBe("task-alpha");
    expect(noticesOf(adapter)).toEqual([]);
  });

  it("is not confirmed when one of its agents could not be given it", async () => {
    await registerWoken(["beta"]);
    await using flows = await watchWorkflows();
    await flows.messages.modifyAll(async (m) => {
      await m.disableRetryDelays([{ name: "join:beta" }]);
      await m.mockStepError(
        { name: "join:beta" },
        new Error("connection refused")
      );
    });
    await receiveTurn(opening);
    await flows.messagesDone(1);

    await receiveTurn(reply);
    await flows.messagesDone(2);

    // Alpha has it, and beta's failure is what the conversation is told.
    expect(
      agents.calls.filter(({ message }) => message.taskId === "task-alpha")
    ).toHaveLength(1);
    expect(noticesOf(adapter)).toEqual([expect.stringContaining("*beta*")]);
    expect(shownOn(adapter)).toEqual(["workStarted 1.1"]);
  });

  it("needs no confirmation from an adapter that has none", async () => {
    delete adapter.messageJoined;
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);

    await receiveTurn(reply);
    await flows.messagesDone(2);

    expect(agents.calls[1].message.taskId).toBe("task-alpha");
    expect(shownOn(adapter)).toEqual(["workStarted 1.1"]);
  });

  it("shows work early when one agent joins and another starts a task", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);
    await registerWoken(["beta"]);

    const create = vi.spyOn(env.MESSAGE_WORKFLOW, "create");
    await receiveTurn(reply);
    await flows.messagesDone(2);

    expect(create.mock.calls[0]?.[0]?.params).toMatchObject({ shown: true });
    expect(await taskOf(reply, "alpha")).toBeNull();
    expect((await taskOf(reply, "beta"))?.taskId).toBe("task-beta");
    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workStarted 1.2"]);
  });

  it("shows work if the registry preflight fails", async () => {
    await registerWoken(["beta"]);
    const create = vi
      .spyOn(env.MESSAGE_WORKFLOW, "create")
      .mockResolvedValue({} as WorkflowInstance);
    const lookup = vi
      .spyOn(agentTasks, "startsAnyTask")
      .mockRejectedValue(new Error("registry unavailable"));

    await receiveTurn(reply);

    expect(lookup).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]?.[0]?.params).toMatchObject({ shown: true });
    expect(shownOn(adapter)).toEqual(["workStarted 1.2"]);
  });

  it("starts its own when the agent refuses the join, and shows it then", async () => {
    agents.onJoin = () => refuses(-32004);
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);

    await receiveTurn(reply);
    await flows.messagesDone(2);

    expect(agents.calls.map((call) => call.message.taskId)).toEqual([
      "",
      "task-alpha",
      ""
    ]);
    expect(await taskOf(reply, "alpha")).toMatchObject({
      status: "pending",
      replyThreadId: "1.1",
      threadKey: "1.1"
    });
    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workStarted 1.2"]);
  });

  it("starts its own once the task is over, in the thread's one context", async () => {
    await updateAgent("alpha", { contextScope: "thread" });
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);
    await completeAgentTask((await taskOf(opening, "alpha"))!.token);

    await receiveTurn(reply);
    await flows.messagesDone(2);

    const [first, second] = agents.calls;
    expect(second.message.taskId).toBe("");
    expect(second.message.contextId).toBe(first.message.contextId);
    expect(first.message.contextId).toBe(
      `agent=remote%3Aalpha&channel=${CHANNEL}&thread=1.1`
    );
  });

  it("wakes a parked task before it goes, so the turn's callbacks find it working", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);
    const { token } = (await taskOf(opening, "alpha"))!;
    await suspendForInput(token);
    let atJoin: string | undefined;
    const take = agents.onJoin;
    agents.onJoin = async (call) => {
      atJoin = (await getAgentTaskByToken(token))?.status;
      return take(call);
    };

    await receiveTurn(reply);
    await flows.messagesDone(2);

    expect(atJoin).toBe("pending");
    expect((await getAgentTaskByToken(token))?.status).toBe("pending");
  });

  it("parks it again when the join is refused", async () => {
    agents.onJoin = () => refuses(-32004);
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);
    const { token } = (await taskOf(opening, "alpha"))!;
    await suspendForInput(token);

    await receiveTurn(reply);
    await flows.messagesDone(2);

    expect((await getAgentTaskByToken(token))?.status).toBe("awaiting-input");
  });

  it("says so, and starts no task, when a join's retries run out", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);
    const { token } = (await taskOf(opening, "alpha"))!;
    await suspendForInput(token);
    await flows.messages.modifyAll(async (m) => {
      await m.disableRetryDelays([{ name: "join:alpha" }]);
      await m.mockStepError(
        { name: "join:alpha" },
        new Error("connection refused")
      );
    });

    await receiveTurn(reply);
    await flows.messagesDone(2);

    // It may have been taken: a task of its own could run it twice.
    expect(await taskOf(reply, "alpha")).toBeNull();
    expect(noticesOf(adapter)).toEqual([
      expect.stringContaining("couldn't be reached")
    ]);
    expect((await getAgentTaskByToken(token))?.status).toBe("awaiting-input");
  });

  it("starts its own when the task has ended since it was routed to", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await flows.messagesDone(1);
    const { token, taskId, contextId } = (await taskOf(opening, "alpha"))!;
    // Stopped here, and an agent that has not heard would still take a message.
    await markAgentTaskCanceled(token);
    await flows.messages.modifyAll((m) =>
      m.mockStepResult(
        { name: "route" },
        {
          routes: [{ kind: "join", task: { token, taskId, contextId } }],
          stopped: false
        }
      )
    );

    await receiveTurn(reply);
    await flows.messagesDone(2);

    expect(agents.calls.map((call) => call.message.taskId)).toEqual(["", ""]);
    expect((await taskOf(reply, "alpha"))?.status).toBe("pending");
  });

  it("joins the task of one that arrived with it", async () => {
    await using flows = await watchWorkflows();

    await Promise.all([receiveTurn(opening), receiveTurn(reply)]);
    await flows.messagesDone(2);

    const tasks = await Promise.all([
      taskOf(opening, "alpha"),
      taskOf(reply, "alpha")
    ]);
    expect(tasks.filter((task) => task !== null)).toHaveLength(1);
    expect(agents.calls.map((call) => call.message.taskId)).toEqual([
      "",
      "task-alpha"
    ]);
  });

  it("waits for a task still being accepted, and joins that one", async () => {
    let accept!: () => void;
    const held = new Promise<void>((resolve) => (accept = resolve));
    const take = agents.onSend;
    agents.onSend = async (call) => {
      await held;
      return take(call);
    };
    await using flows = await watchWorkflows();
    await receiveTurn(opening);
    await vi.waitFor(() => expect(agents.calls).toHaveLength(1), 5_000);

    await receiveTurn(reply);
    accept();
    await flows.messagesDone(2);

    expect(agents.calls[1].message.taskId).toBe("task-alpha");
    expect(await taskOf(reply, "alpha")).toBeNull();
  });
});

describe("a message at the top level while its agent works there", () => {
  const first = turnOf("1.1");
  const second = turnOf("1.2");

  it("joins that task when both are in one session", async () => {
    await updateAgent("alpha", { contextScope: "channel" });
    await using flows = await watchWorkflows();
    await receiveTurn(first);
    await flows.messagesDone(1);

    await receiveTurn(second);
    await flows.messagesDone(2);

    const task = await taskOf(first, "alpha");
    expect(agents.calls[1]).toMatchObject({
      message: { taskId: "task-alpha", contextId: task?.contextId },
      push: { token: task?.token }
    });
    expect(await taskOf(second, "alpha")).toBeNull();
    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "messageJoined 1.2"]);
  });

  it("starts its own when each thread is a session", async () => {
    await updateAgent("alpha", { contextScope: "thread" });
    await using flows = await watchWorkflows();
    await receiveTurn(first);
    await flows.messagesDone(1);

    await receiveTurn(second);
    await flows.messagesDone(2);

    expect((await taskOf(second, "alpha"))?.status).toBe("pending");
    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workStarted 1.2"]);
  });

  it("starts its own when that task waits on a person", async () => {
    await updateAgent("alpha", { contextScope: "channel" });
    await using flows = await watchWorkflows();
    await receiveTurn(first);
    await flows.messagesDone(1);
    await suspendForInput((await taskOf(first, "alpha"))!.token);

    await receiveTurn(second);
    await flows.messagesDone(2);

    expect((await taskOf(second, "alpha"))?.status).toBe("pending");
    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workStarted 1.2"]);
  });
});
