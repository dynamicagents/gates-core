import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { collectIfEventDrained, parkTask, wakeTask } from "./ledger.js";
import {
  completeAgentTask,
  createAgentTask,
  getAgentTaskByToken
} from "../storage/agent-tasks.js";
import { registerAgent } from "../storage/agents.js";
import { installTestChannel, type TestChannel } from "../testing/index.js";
import { useStorageReset } from "../../test/helpers/storage.js";

useStorageReset();

let channel: TestChannel;

async function seedTask(token: string): Promise<void> {
  await createAgentTask({
    token,
    taskId: "task-1",
    agentName: "alpha",
    channelId: "C1",
    messageId: "1.1",
    replyThreadId: null,
    threadKey: "1.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "ctx-1"
  });
}

beforeEach(async () => {
  channel = installTestChannel();
  await registerAgent({
    name: "alpha",
    kind: "remote",
    a2aEndpoint: "https://agent.example.com/a2a",
    tenantId: "main",
    notifyOn: "mention"
  });
  await seedTask("tok-1");
});

afterEach(() => {
  vi.restoreAllMocks();
});

function signals(): unknown[][] {
  return channel.calls
    .filter((c) => c.method === "taskLedgerChanged")
    .map((c) => c.args);
}

describe("the task ledger", () => {
  it("nudges the channel when a task parks and wakes", async () => {
    expect(await parkTask("tok-1", "Ev1")).toBe(true);
    expect(await wakeTask("tok-1")).toBe(true);
    expect(signals()).toEqual([
      ["Ev1", {}],
      ["Ev1", {}]
    ]);
  });

  it("starts an answered task's own leg afresh", async () => {
    await wakeTask("tok-1", true);
    expect(signals()).toEqual([["Ev1", { fresh: "tok-1" }]]);
  });

  it("says an event drained only once nothing of it is pending", async () => {
    await collectIfEventDrained("Ev1", { routed: true });
    expect(signals()).toEqual([]);

    await completeAgentTask("tok-1");
    await collectIfEventDrained("Ev1", { routed: true });
    expect(signals()).toEqual([["Ev1", { routed: true }]]);
  });

  it("holds the drain until the last task of a fan-out is done", async () => {
    await seedTask("tok-2");
    await collectIfEventDrained("Ev1");
    expect(signals()).toEqual([]);

    await completeAgentTask("tok-1");
    await collectIfEventDrained("Ev1");
    expect(signals()).toEqual([]);

    await completeAgentTask("tok-2");
    await collectIfEventDrained("Ev1");
    expect(signals()).toEqual([["Ev1", {}]]);
  });

  it("keeps the row's change when the nudge fails, logging it at error level", async () => {
    channel.failing.add("taskLedgerChanged");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await parkTask("tok-1", "Ev1")).toBe(true);

    expect((await getAgentTaskByToken("tok-1"))?.status).toBe("awaiting-input");
    expect(error).toHaveBeenCalledWith(
      "[ledger] task ledger signal failed",
      expect.objectContaining({ eventId: "Ev1" })
    );
  });
});
