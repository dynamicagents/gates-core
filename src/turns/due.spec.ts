import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testEnv as env } from "../../test/helpers/env.js";
import {
  __resetGateForTests,
  choiceForm,
  refuses,
  registrySql,
  useStorageReset
} from "../testing/index.js";
import {
  installTestAdapter,
  type TestAdapter
} from "../../test/helpers/adapter.js";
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
import {
  completeAgentTask,
  getAgentTaskByToken,
  recordAgentTaskError,
  resumeFromInput,
  suspendForInput
} from "../storage/agent-tasks.js";
import { unregisterAgent, updateAgent } from "../storage/agents.js";
import {
  claimHitlAnswer,
  createHitlForm,
  getHitlForm,
  reopenHitlForm
} from "../storage/hitl-forms.js";
import { armRegistryAlarm } from "../storage/registry.js";
import { registry } from "../storage/stub.js";
import { receiveTurn } from "./receive.js";

/** What the registry's alarm settles, and when it is set to. */

useStorageReset();

let adapter: TestAdapter;
let agents: StubbedAgents;

const turn = turnOf("1.1");
const HOUR = 60 * 60;

beforeEach(() => {
  adapter = installTestAdapter();
  agents = stubAgents();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Let time pass for the registry, by moving what it recorded into the past. */
async function pass(seconds: number): Promise<void> {
  await registrySql(
    `UPDATE da_agent_tasks SET created_at = created_at - ${seconds},
       expires_at = expires_at - ${seconds}, error_due_at = error_due_at - ${seconds}`
  );
  await registrySql(
    `UPDATE da_working_messages SET shown_at = shown_at - ${seconds},
       check_at = check_at - ${seconds}`
  );
}

/** Seconds until the alarm, or null for none. */
const alarmIn = () =>
  runInDurableObject(registry(), async (_registry, state) => {
    const at = await state.storage.getAlarm();
    return at === null ? null : Math.round((at - Date.now()) / 1000);
  });

/**
 * Ring the alarm, once any already ringing is over. A write that finds something
 * overdue has the runtime ring it at once, and asking then does nothing.
 */
const ring = () =>
  vi.waitFor(async () =>
    expect(await runDurableObjectAlarm(registry())).toBe(true)
  );

describe("a task past its deadline", () => {
  it("is stopped by the alarm itself, its agent asked and its thread told", async () => {
    // Seconds after its agent has accepted it, however busy the machine.
    await registerWoken(["alpha"], 3);
    await using flows = await watchWorkflows();

    await receiveTurn(turn);
    await flows.stopsDone(1);

    expect((await taskOf(turn, "alpha"))?.status).toBe("canceled");
    expect(agents.calls.map(({ method }) => method)).toEqual([
      "SendMessage",
      "CancelTask"
    ]);
    expect(noticesOf(adapter)).toEqual([
      "⏱️ *Agent alpha* didn't reply within the 3 seconds limit, so the gate stopped it. Any later reply will be discarded."
    ]);
    // The stop's Workflow takes it off, and so may the alarm its end sets.
    expect([...new Set(shownOn(adapter))]).toEqual([
      "workStarted 1.1",
      "workEnded 1.1"
    ]);
  });

  it("is told of once, whether or not its agent takes the stop", async () => {
    await registerWoken(["alpha"], HOUR);
    agents.onCancel = () => refuses(-32004);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    // The limit it was held to, whatever the agent's has become since.
    await updateAgent("alpha", { taskDeadlineSeconds: 2 * HOUR });

    await pass(HOUR + 1);
    await ring();
    await ring();
    await flows.stopsDone(1);

    expect(await flows.stops.get()).toHaveLength(1);
    expect(noticesOf(adapter)).toEqual([
      expect.stringContaining("the 1 hour limit")
    ]);
  });

  it("leaves a sibling with time left to run, and the message showing it", async () => {
    await registerWoken(["short"], 600);
    await registerWoken(["long"], 2 * HOUR);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);

    await pass(601);
    await ring();
    await flows.stopsDone(1);
    expect((await taskOf(turn, "short"))?.status).toBe("canceled");
    expect((await taskOf(turn, "long"))?.status).toBe("pending");
    expect(shownOn(adapter)).toEqual(["workStarted 1.1"]);

    await pass(2 * HOUR);
    await ring();
    await flows.stopsDone(2);
    expect((await taskOf(turn, "long"))?.status).toBe("canceled");
    // Maybe twice: the alarm looked at the message as well.
    expect(shownOn(adapter)).toContain("workEnded 1.1");
    expect(noticesOf(adapter)).toHaveLength(2);
  });

  it("never ends while it is parked on a person", async () => {
    await registerWoken(["alpha"], 600);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    await suspendForInput((await taskOf(turn, "alpha"))!.token);

    await pass(24 * HOUR);
    await ring();

    expect((await taskOf(turn, "alpha"))?.status).toBe("awaiting-input");
    expect(noticesOf(adapter)).toEqual([]);
  });

  it("stays due until a Workflow has its stop", async () => {
    await registerWoken(["alpha"], HOUR);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    await pass(HOUR + 1);
    const create = vi
      .spyOn(env.CANCEL_WORKFLOW, "create")
      .mockRejectedValue(new Error("workflows unavailable"));

    await ring();
    // Over at its deadline all the same: a reply after it is not let through.
    expect((await taskOf(turn, "alpha"))?.status).toBe("canceled");
    expect(noticesOf(adapter)).toEqual([]);
    expect(await alarmIn()).toBeGreaterThan(50);
    expect(await alarmIn()).toBeLessThanOrEqual(60);

    create.mockRestore();
    await ring();
    await flows.stopsDone(1);
    expect(noticesOf(adapter)).toHaveLength(1);
  });
});

describe("a reply the gate turned away", () => {
  beforeEach(async () => {
    await registerWoken(["alpha"], 2 * HOUR);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
  });

  it("is told of once its sender's retries are over, and stops nothing", async () => {
    const { token } = (await taskOf(turn, "alpha"))!;
    // However far into the task it happens.
    await pass(HOUR);
    await recordAgentTaskError(token, "bad signature");
    await ring();
    expect(noticesOf(adapter)).toEqual([]);

    await pass(6 * 60);
    await ring();
    await ring();
    expect(noticesOf(adapter)).toEqual([
      "*Agent alpha* failed to deliver a reply: bad signature. If you don't hear back, please contact the agent developer."
    ]);
    expect((await getAgentTaskByToken(token))?.status).toBe("pending");
  });

  it("stays to be told of while the platform takes no notice", async () => {
    const { token } = (await taskOf(turn, "alpha"))!;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await recordAgentTaskError(token, "bad signature");
    await pass(6 * 60);
    adapter.failing.add("notify");

    await ring();
    expect(await alarmIn()).toBeGreaterThan(50);
    expect(await alarmIn()).toBeLessThanOrEqual(60);

    adapter.failing.delete("notify");
    await ring();
    await ring();
    // The one that failed was recorded too.
    expect(noticesOf(adapter)).toHaveLength(2);
  });
});

describe("a prompt past its time", () => {
  it("expires at it, and its agent is told", async () => {
    await registerWoken(["alpha"], HOUR);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    const { token } = (await taskOf(turn, "alpha"))!;
    await suspendForInput(token);

    await createHitlForm({
      requestId: "req-1",
      token,
      taskId: "task-alpha",
      contextId: "ctx-1",
      agentName: "alpha",
      channelId: CHANNEL,
      replyThreadId: null,
      request: choiceForm("req-1"),
      deadlineAt: Math.floor(Date.now() / 1000) + 1
    });
    // The last thing it comes to: the task is woken before the agent is told.
    await vi.waitFor(
      () =>
        expect(agents.calls.at(-1)?.message).toMatchObject({
          messageId: `${token}:t:req-1`,
          taskId: "task-alpha"
        }),
      5_000
    );

    expect((await getHitlForm("req-1"))?.status).toBe("expired");
    expect((await getAgentTaskByToken(token))?.status).toBe("pending");
  });

  it("leaves the task to its agent, however old, in the ring that sweeps", async () => {
    await registerWoken(["alpha"], HOUR);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    const { token } = (await taskOf(turn, "alpha"))!;
    await suspendForInput(token);
    await createHitlForm({
      requestId: "req-1",
      token,
      taskId: "task-alpha",
      contextId: "ctx-1",
      agentName: "alpha",
      channelId: CHANNEL,
      replyThreadId: null,
      request: choiceForm("req-1"),
      deadlineAt: Math.floor(Date.now() / 1000) + 300
    });

    await pass(31 * 24 * HOUR);
    await registrySql(
      "UPDATE da_hitl_forms SET deadline_at = deadline_at - 301"
    );
    await ring();

    expect((await getHitlForm("req-1"))?.status).toBe("expired");
    expect((await getAgentTaskByToken(token))?.status).toBe("pending");
  });

  it("expires at it after an answer that could not be handed over", async () => {
    await registerWoken(["alpha"], 24 * HOUR);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    const { token } = (await taskOf(turn, "alpha"))!;
    await createHitlForm({
      requestId: "req-1",
      token,
      taskId: "task-alpha",
      contextId: "ctx-1",
      agentName: "alpha",
      channelId: CHANNEL,
      replyThreadId: null,
      request: choiceForm("req-1"),
      deadlineAt: Math.floor(Date.now() / 1000) + 300
    });
    await claimHitlAnswer("req-1", { answers: {}, answeredBy: "U2" });
    // Whatever rings meanwhile finds no prompt open.
    await ring();
    expect(await alarmIn()).toBeGreaterThan(300);

    await reopenHitlForm("req-1");

    expect(await alarmIn()).toBeLessThanOrEqual(300);
  });
});

describe("a message still showing its work", () => {
  beforeEach(async () => {
    await registerWoken(["alpha"], 24 * HOUR);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
  });

  it("has it taken off once its agent is unregistered, its task with it", async () => {
    await unregisterAgent("alpha");

    await vi.waitFor(
      () =>
        expect(shownOn(adapter)).toEqual(["workStarted 1.1", "workEnded 1.1"]),
      5_000
    );
    await vi.waitFor(
      async () => expect(await alarmIn()).toBeGreaterThan(23 * HOUR),
      5_000
    );
  });

  it("is looked at again when nothing took it off, ever more rarely", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The task ended, and whatever was to take the work off never got to it.
    await completeAgentTask((await taskOf(turn, "alpha"))!.token);
    adapter.failing.add("workEnded");

    await pass(15 * 60);
    await ring();
    expect(shownOn(adapter)).toHaveLength(2);
    expect(await alarmIn()).toBeGreaterThan(14 * 60);

    await pass(HOUR);
    await ring();
    expect(shownOn(adapter)).toHaveLength(3);
    expect(await alarmIn()).toBeGreaterThan(HOUR);

    adapter.failing.delete("workEnded");
    await pass(2 * HOUR);
    await ring();
    expect(shownOn(adapter)).toHaveLength(4);
    expect(await alarmIn()).toBeGreaterThan(23 * HOUR);
  });

  it("is left alone while a task of it is open", async () => {
    await pass(15 * 60);
    await ring();
    expect(shownOn(adapter)).toEqual(["workStarted 1.1"]);
  });
});

describe("the alarm", () => {
  it("settles an imported task without another message or task write", async () => {
    await registerWoken(["alpha"], HOUR);
    await using flows = await watchWorkflows();
    await registrySql(`
      INSERT INTO da_agent_tasks (
        token, task_id, agent_name, channel_id, message_id, thread_key,
        event_id, started_by, context_id, deadline_seconds, expires_at
      ) VALUES (
        'imported-task', 'task-a', 'alpha', 'C1', '1.1', '1.1',
        'Ev1', 'U1', 'ctx-a', 60, unixepoch() - 1
      )
    `);
    expect(await alarmIn()).toBeNull();

    await armRegistryAlarm();
    await flows.stopsDone(1);

    expect((await getAgentTaskByToken("imported-task"))?.status).toBe(
      "canceled"
    );
  });

  it("is set for what is due first, and never put off by more work", async () => {
    await registerWoken(["alpha"], 600);
    // Every message its own session, so each starts a task.
    await updateAgent("alpha", { contextScope: "thread" });
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    expect(await alarmIn()).toBeLessThanOrEqual(600);
    expect(await alarmIn()).toBeGreaterThan(590);

    // Overdue, on a gate whose every message sets the alarm once more.
    await pass(601);
    await receiveTurn(turnOf("2.1"));
    await flows.stopsDone(1);
    expect((await taskOf(turn, "alpha"))?.status).toBe("canceled");
  });

  it("rings once a day at least, however busy or idle the gate", async () => {
    await registerWoken(["alpha"], 48 * HOUR);
    // Every message its own session, so each starts a task.
    await updateAgent("alpha", { contextScope: "thread" });
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    await registrySql("DELETE FROM da_working_messages");
    await runInDurableObject(registry(), (_registry, state) => {
      state.storage.kv.put("sweep_at", Date.now() + HOUR * 1000);
    });

    // Work with later deadlines does not put it off.
    await receiveTurn(turnOf("2.1"));
    await flows.messagesDone(2);
    await registrySql("DELETE FROM da_working_messages");
    await suspendForInput((await taskOf(turn, "alpha"))!.token);
    await resumeFromInput((await taskOf(turn, "alpha"))!.token);
    expect(await alarmIn()).toBeLessThanOrEqual(HOUR);

    await completeAgentTask((await taskOf(turn, "alpha"))!.token);
    await completeAgentTask((await taskOf(turnOf("2.1"), "alpha"))!.token);
    await ring();
    expect(await alarmIn()).toBeGreaterThan(23 * HOUR);
    expect(await alarmIn()).toBeLessThanOrEqual(24 * HOUR);
  });

  it("drops the rows nothing is owed to any more", async () => {
    await registerWoken(["alpha"], 600);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    const { token } = (await taskOf(turn, "alpha"))!;
    await completeAgentTask(token);

    await pass(31 * 24 * HOUR);
    await ring();

    expect(await getAgentTaskByToken(token)).toBeNull();
  });

  it("ends and tells nothing while no adapter is installed", async () => {
    await registerWoken(["alpha"], 600);
    await using flows = await watchWorkflows();
    await receiveTurn(turn);
    await flows.messagesDone(1);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    __resetGateForTests();

    await pass(601);
    await ring();

    expect((await taskOf(turn, "alpha"))?.status).toBe("pending");
    expect(error).toHaveBeenCalled();
    expect(await alarmIn()).toBeGreaterThan(50);
  });
});
