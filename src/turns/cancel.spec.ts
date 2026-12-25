import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { testEnv as env } from "../../test/helpers/env.js";
import { resolveTargets } from "../routing/resolve.js";
import {
  completeAgentTask,
  stopMessage,
  suspendForInput
} from "../storage/agent-tasks.js";
import { refuses, useStorageReset } from "../testing/index.js";
import {
  installTestAdapter,
  type TestAdapter
} from "../../test/helpers/adapter.js";
import { deadlineLabel } from "./cancel.js";
import { receiveStop, receiveTurn } from "./receive.js";
import type { InboundStop } from "./types.js";

/**
 * A person's stop, from the adapter handing it over to every task of the
 * message having ended. A deadline's is `due.spec.ts`.
 */

useStorageReset();

let adapter: TestAdapter;
let agents: StubbedAgents;

const turn = turnOf("1.1");
const STOP: InboundStop = {
  eventId: "Ev-stop",
  message: { channelId: CHANNEL, messageId: "1.1" },
  userId: "U2"
};

const methods = () => agents.calls.map(({ method }) => method);

beforeEach(async () => {
  adapter = installTestAdapter();
  agents = stubAgents();
  await registerWoken(["alpha"]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a stop", () => {
  it("ends every task of the message, asks each agent, and says so once", async () => {
    await registerWoken(["beta"]);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    // Parked on a person is still stopped.
    await suspendForInput((await taskOf(turn, "beta"))!.token);

    await receiveStop(STOP);
    await flows.stopsDone(1);

    for (const name of ["alpha", "beta"]) {
      expect((await taskOf(turn, name))?.status).toBe("canceled");
    }
    expect(
      agents.calls
        .filter(({ method }) => method === "CancelTask")
        .map(({ tenant }) => tenant)
        .sort()
    ).toEqual(["alpha", "beta"]);
    expect(noticesOf(adapter)).toEqual(["🛑 Stopped."]);
    expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workEnded 1.1"]);
  });

  it("cancels using a full task row cached before the projection", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    const cached = await stopMessage(STOP.message, STOP.eventId);
    expect(cached[0]).toMatchObject({
      taskId: "task-alpha",
      status: "pending"
    });
    await flows.stops.modifyAll((m) =>
      m.mockStepResult({ name: "resolve-tasks" }, cached)
    );

    await receiveStop(STOP);
    await flows.stopsDone(1);

    expect(methods()).toEqual(["SendMessage", "CancelTask"]);
    expect(noticesOf(adapter)).toEqual(["🛑 Stopped."]);
  });

  it("says which agents would not stop, beside those that did", async () => {
    await registerWoken(["beta"]);
    const stop = agents.onCancel;
    agents.onCancel = (call) =>
      call.tenant === "beta" ? refuses(-32004) : stop(call);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);

    await receiveStop(STOP);
    await flows.stopsDone(1);

    // It may run on, but the stop stands: its reply will be dropped.
    expect((await taskOf(turn, "beta"))?.status).toBe("canceled");
    expect(noticesOf(adapter)).toEqual([
      "🛑 Stopped.",
      expect.stringMatching(/\*Agent beta\* couldn't be stopped mid-run/)
    ]);
  });

  it("does nothing to a message with no work left", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    await completeAgentTask((await taskOf(turn, "alpha"))!.token);

    await receiveStop(STOP);
    await flows.stopsDone(1);

    expect(methods()).toEqual(["SendMessage"]);
    expect(noticesOf(adapter)).toEqual([]);
  });

  it("is carried out once, however often the platform delivers it", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);

    await receiveStop(STOP);
    await receiveStop(STOP);
    await flows.stopsDone(1);

    expect(await flows.stops.get()).toHaveLength(1);
    expect(noticesOf(adapter)).toEqual(["🛑 Stopped."]);
  });

  it("tells the conversation again, and no agent, when a notice failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    await flows.stops.modifyAll(async (m) => {
      await m.disableRetryDelays([{ name: "notice:0" }]);
      await m.mockStepError({ name: "notice:0" }, new Error("busy"), 1);
    });

    await receiveStop(STOP);
    await flows.stopsDone(1);

    expect(methods()).toEqual(["SendMessage", "CancelTask"]);
    expect(noticesOf(adapter)).toEqual(["🛑 Stopped."]);
  });
});

describe("a stop no Workflow could be started for", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
  });

  it("is told of while agents are working on, who still are", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    vi.spyOn(env.CANCEL_WORKFLOW, "create").mockRejectedValue(
      new Error("workflows unavailable")
    );

    await receiveStop(STOP);

    expect(noticesOf(adapter)).toEqual([
      expect.stringContaining("Nothing was stopped")
    ]);
    expect((await taskOf(turn, "alpha"))?.status).toBe("pending");
  });

  it("is not where there was nothing to stop", async () => {
    vi.spyOn(env.CANCEL_WORKFLOW, "create").mockRejectedValue(
      new Error("workflows unavailable")
    );

    await receiveStop(STOP);

    expect(noticesOf(adapter)).toEqual([]);
  });
});

describe("a stop that lands before the message has a task", () => {
  /** Stop the message once it has come, and only then let its Workflow start. */
  async function stopBeforeRouting(
    flows: Awaited<ReturnType<typeof watchWorkflows>>
  ): Promise<void> {
    const receivedAt = Date.now();
    const targets = await resolveTargets({
      channelId: CHANNEL,
      direct: turn.direct,
      text: turn.text
    });
    await receiveStop(STOP);
    await flows.stopsDone(1);
    await env.MESSAGE_WORKFLOW.create({
      params: { turn, receivedAt, targets, shown: true }
    });
    await flows.messagesDone(1);
  }

  it("keeps it from every agent, and says so once", async () => {
    await registerWoken(["beta"]);
    await using flows = await watchWorkflows();

    await stopBeforeRouting(flows);

    expect(agents.calls).toEqual([]);
    expect(await taskOf(turn, "alpha")).toBeNull();
    expect(noticesOf(adapter)).toEqual(["🛑 Stopped."]);
    expect(shownOn(adapter)).toEqual(["workEnded 1.1"]);
  });

  it("does not keep a later turn of the same message, an edit say", async () => {
    await using flows = await watchWorkflows();
    await stopBeforeRouting(flows);

    const edit = { ...turn, eventId: "Ev-edit" };
    await receiveTurn(edit);
    await flows.messagesDone(2);

    expect((await taskOf(edit, "alpha"))?.status).toBe("pending");
  });

  it("keeps it from an agent that then refuses to be joined", async () => {
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    const reply = turnOf("1.2", "1.1");
    agents.onJoin = async () => {
      await receiveStop({
        ...STOP,
        message: { channelId: CHANNEL, messageId: "1.2" }
      });
      await flows.stopsDone(1);
      return refuses(-32004);
    };

    await receiveTurn(reply);
    await flows.messagesDone(2);

    expect(await taskOf(reply, "alpha")).toBeNull();
    expect((await taskOf(turn, "alpha"))?.status).toBe("pending");
  });
});

describe("a stop that lands before the agent has accepted the task", () => {
  /** Put the stop through while the agent still holds the message. */
  async function stopWhileSending(): Promise<string | undefined> {
    await using flows = await watchWorkflows();
    let during: string | undefined;
    const accept = agents.onSend;
    agents.onSend = async (call) => {
      await receiveStop(STOP);
      await flows.stopsDone(1);
      during = (await taskOf(turn, "alpha"))?.status;
      return accept(call);
    };
    await receiveTurn(turn);
    await flows.messagesDone(1);
    return during;
  }

  it("ends the task there and then, and asks the agent once it has its id", async () => {
    expect(await stopWhileSending()).toBe("canceled");

    expect(methods()).toEqual(["SendMessage", "CancelTask"]);
    expect(await taskOf(turn, "alpha")).toMatchObject({
      status: "canceled",
      taskId: "task-alpha"
    });
    expect(noticesOf(adapter)).toEqual(["🛑 Stopped."]);
  });

  it("says so when the agent, asked at last, would not stop", async () => {
    agents.onCancel = () => refuses(-32004);

    await stopWhileSending();

    expect(noticesOf(adapter)).toEqual([
      "🛑 Stopped.",
      expect.stringContaining("couldn't be stopped mid-run")
    ]);
  });

  it("says nothing of an agent that refused a task already stopped", async () => {
    const accept = agents.onSend;
    agents.onSend = async (call) => {
      await accept(call);
      return refuses(-32009);
    };

    await stopWhileSending();

    expect(noticesOf(adapter)).toEqual(["🛑 Stopped."]);
  });

  it("keeps the message from being sent again, when the first send failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await using flows = await watchWorkflows();
    await flows.messages.modifyAll((m) =>
      m.disableRetryDelays([{ name: "dispatch:alpha" }])
    );
    agents.onSend = async () => {
      await receiveStop(STOP);
      await flows.stopsDone(1);
      throw new Error("connection reset");
    };

    await receiveTurn(turn);
    await flows.messagesDone(1);

    expect(methods()).toEqual(["SendMessage"]);
    expect(noticesOf(adapter)).toEqual(["🛑 Stopped."]);
  });
});

describe("deadlineLabel", () => {
  it.each([
    [3600, "1 hour"],
    [7200, "2 hours"],
    [60, "1 minute"],
    [5400, "90 minutes"],
    [1, "1 second"],
    // Never rounded: this is the limit the admin chose.
    [90, "90 seconds"],
    [3601, "3601 seconds"]
  ])("reads %i seconds as %s", (seconds, label) => {
    expect(deadlineLabel(seconds)).toBe(label);
  });
});
