import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  completeAgentTask,
  createAgentTask,
  suspendForInput
} from "../storage/agent-tasks.js";
import { registerAgent } from "../storage/agents.js";
import { registrySql, useStorageReset } from "../testing/index.js";
import {
  installTestAdapter,
  type TestAdapter
} from "../../test/helpers/adapter.js";
import { settleMessage, showWorking } from "./ledger.js";

/**
 * What a message shows while its agents work. That the registry's alarm comes
 * back to one that still shows it is `src/turns/due.spec.ts`.
 */

useStorageReset();

let adapter: TestAdapter;

const MESSAGE = { channelId: "C1", messageId: "1.1" };

beforeEach(async () => {
  adapter = installTestAdapter();
  await registerAgent({
    name: "alpha",
    kind: "remote",
    a2aEndpoint: "https://agent.example.com/a2a",
    tenantId: "main",
    notifyOn: "mention"
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function seedTask(token: string): Promise<void> {
  await createAgentTask({
    token,
    taskId: "task-1",
    agentName: "alpha",
    ...MESSAGE,
    replyThreadId: null,
    threadKey: "1.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "ctx-1"
  });
}

const callsOf = (method: "workStarted" | "workEnded") =>
  adapter.calls.filter((c) => c.method === method).map((c) => c.args);

/** The messages kept as showing their work. */
const working = () =>
  registrySql("SELECT channel_id, message_id FROM da_working_messages");

describe("a message's work", () => {
  it("shows while a task of it is open, and no longer once the last ends", async () => {
    await showWorking({ ...MESSAGE, replyThreadId: "1.0" } as typeof MESSAGE);
    await seedTask("tok-1");
    await seedTask("tok-2");
    expect(callsOf("workStarted")).toEqual([[MESSAGE]]);
    expect(await working()).toHaveLength(1);

    await completeAgentTask("tok-1");
    await settleMessage(MESSAGE);
    // Parked on a person is still open: a stop can still end it.
    await suspendForInput("tok-2");
    await settleMessage(MESSAGE);
    expect(callsOf("workEnded")).toEqual([]);

    await completeAgentTask("tok-2");
    await settleMessage(MESSAGE);
    expect(callsOf("workEnded")).toEqual([[MESSAGE]]);
    expect(await working()).toEqual([]);
  });

  it("is kept as shown when the platform refused to show it, which may have", async () => {
    adapter.failing.add("workStarted");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await showWorking(MESSAGE);

    expect(error).toHaveBeenCalled();
    expect(await working()).toHaveLength(1);
  });

  it("is kept as shown when it could not be taken off", async () => {
    adapter.failing.add("workEnded");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await showWorking(MESSAGE);

    await settleMessage(MESSAGE);

    expect(error).toHaveBeenCalled();
    expect(await working()).toHaveLength(1);
  });
});
