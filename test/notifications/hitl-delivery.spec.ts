import { describe, it, expect, beforeEach } from "vitest";
import { TaskState } from "@a2a-js/sdk";
import { testEnv as env } from "../helpers/env.js";
import { registerAgent, getAgent } from "../../src/storage/agents.js";
import {
  completeAgentTask,
  createAgentTask,
  getAgentTaskByToken,
  resumeFromInput,
  STARTED_BY_PROCESS,
  STARTED_BY_UNKNOWN
} from "../../src/storage/agent-tasks.js";
import { claimHitlAnswer, getHitlForm } from "../../src/storage/hitl-forms.js";
import { deliverTask } from "../../src/notifications/shared.js";
import { closeOpenHitlPrompts } from "../../src/hitl/lifecycle.js";
import { HITL_APPROVE_OPTION_ID } from "../../src/hitl/protocol.js";
import { dataPart, textPart } from "../../src/a2a/parts.js";
import type { TaskSnapshot } from "../../src/a2a/snapshot.js";
import type {
  HitlFormView,
  HitlPromptState,
  PostedHitlForm
} from "../../src/contract/channel.js";
import {
  installTestChannel,
  type TestChannel
} from "../../src/testing/index.js";
import { makeSnapshot } from "../helpers/a2a.js";
import { useStorageReset } from "../helpers/storage.js";
import { approvalForm, choiceForm } from "../helpers/hitl.js";

useStorageReset();

/**
 * The human-in-the-loop half of a task's delivery: what core asks the channel
 * to show, when, and what it asks to change. How a prompt looks, and whom it
 * mentions, is the channel's.
 */

function hitlTask(
  requestId: string,
  opts: { state?: TaskState; withDataPart?: boolean; messageId?: string } = {}
): TaskSnapshot {
  const fallback = textPart("Proceed with deletion?");
  const request = dataPart(choiceForm(requestId, "Proceed with deletion?"));
  return makeSnapshot({
    id: "task-1",
    contextId: "C1:1700.1",
    state: opts.state ?? TaskState.TASK_STATE_INPUT_REQUIRED,
    messageId: opts.messageId ?? `${requestId}:u1`,
    parts: opts.withDataPart === false ? [fallback] : [fallback, request]
  });
}

/** The same, asking a person to approve something rather than to pick. */
function approvalTask(requestId: string): TaskSnapshot {
  return makeSnapshot({
    id: "task-1",
    contextId: "C1:1700.1",
    state: TaskState.TASK_STATE_INPUT_REQUIRED,
    messageId: `${requestId}:u1`,
    parts: [textPart("Approve the plan?"), dataPart(approvalForm(requestId))]
  });
}

/** Who started the task every test here delivers for, and who else is around. */
const STARTER = "U1";
const OTHER = "U2";

let channel: TestChannel;

beforeEach(async () => {
  channel = installTestChannel();
  await registerAgent({
    name: "remoteagent",
    kind: "remote",
    a2aEndpoint: "https://agent.example.com/a2a",
    tenantId: "main",
    notifyOn: "mention"
  });
  await createAgentTask({
    token: "tok-del",
    taskId: "task-1",
    agentName: "remoteagent",
    channelId: "C1",
    messageId: "1700.1",
    replyThreadId: "1700.1",
    threadKey: "1700.1",
    eventId: "Ev1",
    startedBy: STARTER,
    contextId: "ctx-1"
  });
});

async function deliver(snapshot: TaskSnapshot) {
  const row = await getAgentTaskByToken("tok-del");
  const agent = await getAgent("remoteagent");
  await deliverTask("tok-del", row!, agent!, snapshot);
}

/** Every prompt core asked the channel to show, with where it went. */
function asked(): { ref: unknown; form: HitlFormView }[] {
  return channel.calls
    .filter((c) => c.method === "askHuman")
    .map((c) => ({ ref: c.args[0], form: c.args[1] as HitlFormView }));
}

/** Every prompt update core asked for. */
function updated(): { form: PostedHitlForm; state: HitlPromptState }[] {
  return channel.calls
    .filter((c) => c.method === "updateHumanPrompt")
    .map((c) => ({
      form: c.args[0] as PostedHitlForm,
      state: c.args[1] as HitlPromptState
    }));
}

function delivered(): unknown[][] {
  return channel.calls.filter((c) => c.method === "deliver").map((c) => c.args);
}

describe("deliverTask: HITL input-required branch", () => {
  it("asks the channel, persists the request, and parks the task", async () => {
    await deliver(hitlTask("req-del-1"));

    // Asked once, in the task's reply thread, as the agent.
    const prompts = asked();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].ref).toEqual({
      channelId: "C1",
      replyThreadId: "1700.1"
    });
    expect(prompts[0].form.requestId).toBe("req-del-1");
    expect(prompts[0].form.author).toEqual({
      displayName: "remoteagent",
      iconUrl: null
    });

    // Persisted the request, awaiting an answer, with the prompt id recorded.
    const req = await getHitlForm("req-del-1");
    expect(req?.status).toBe("awaiting");
    expect(req?.taskId).toBe("task-1");
    expect(req?.contextId).toBe("C1:1700.1");
    expect(req?.promptMessageId).toBe("prompt-1");

    // Parked the paired task row (non-terminal, not drained).
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe(
      "awaiting-input"
    );
  });

  it("does not ask twice on an at-least-once redelivery", async () => {
    await deliver(hitlTask("req-del-2"));
    await deliver(hitlTask("req-del-2")); // same requestId redelivered
    expect(asked()).toHaveLength(1);
  });

  it("does not ask twice on a redelivery when the channel posted nothing to change", async () => {
    // A channel that shows the question somewhere it cannot later edit.
    let asks = 0;
    channel.askHuman = async () => {
      asks++;
      return { promptId: null };
    };
    await deliver(hitlTask("req-noid"));
    await deliver(hitlTask("req-noid")); // same requestId redelivered

    expect(asks).toBe(1);
    expect((await getHitlForm("req-noid"))?.status).toBe("awaiting");
  });

  it("does not ask twice when the same update arrives while the first is still asking", async () => {
    // The first delivery is held inside the channel's call, with nothing
    // recorded yet, which is all a second delivery of the update can see.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let asks = 0;
    channel.askHuman = async () => {
      asks++;
      await held;
      return { promptId: `prompt-${asks}` };
    };

    const first = deliver(hitlTask("req-overlap"));
    await expect.poll(() => asks).toBe(1);
    // Refused, not answered: its sender tries again, and finds the prompt.
    await expect(deliver(hitlTask("req-overlap"))).rejects.toThrow(
      /being delivered by another callback/
    );
    release();
    await first;
    await deliver(hitlTask("req-overlap"));

    expect(asks).toBe(1);
    expect((await getHitlForm("req-overlap"))?.promptMessageId).toBe(
      "prompt-1"
    );
  });

  it("asks again at once after an ask that failed", async () => {
    channel.failing.add("askHuman");
    await expect(deliver(hitlTask("req-failed"))).rejects.toThrow();
    channel.failing.delete("askHuman");

    await deliver(hitlTask("req-failed"));

    expect(asked()).toHaveLength(2);
    expect((await getHitlForm("req-failed"))?.promptMessageId).toBe("prompt-1");
  });

  it("takes over a delivery that died before it recorded anything, once its claim lapsed", async () => {
    // The form exists and nothing was recorded for it, as a delivery killed
    // between the two leaves it.
    let died = false;
    channel.askHuman = async () => {
      died = true;
      // Never settles: the isolate is gone.
      return new Promise<never>(() => {});
    };
    void deliver(hitlTask("req-dead"));
    await expect.poll(() => died).toBe(true);

    let asks = 0;
    channel.askHuman = async () => {
      asks++;
      return { promptId: "prompt-recovered" };
    };
    await env.DB.prepare(
      "UPDATE hitl_forms SET prompt_claimed_at = unixepoch() - 60 WHERE request_id = ?"
    )
      .bind("req-dead")
      .run();
    await deliver(hitlTask("req-dead"));

    expect(asks).toBe(1);
    expect((await getHitlForm("req-dead"))?.promptMessageId).toBe(
      "prompt-recovered"
    );
  });

  it("closes a prompt with no id whose task ended while it was being shown", async () => {
    // The final status closed the task's prompts before this form existed,
    // and the task completes mid-ask, so only this delivery can close it.
    channel.askHuman = async () => {
      await completeAgentTask("tok-del");
      return { promptId: null };
    };

    await deliver(hitlTask("req-noid-raced"));

    // Nothing to update, but the form no longer waits for its TTL.
    expect((await getHitlForm("req-noid-raced"))?.status).toBe("canceled");
    expect(updated()).toHaveLength(0);
  });

  it("does not ask when the task completed concurrently", async () => {
    // A stale snapshot: the delivery boundary reads `row` (still pending) before
    // dispatching, then a terminal callback or a stop completes the task before
    // this input-required update parks it. Asking would strand a prompt whose
    // answer can't resume.
    const staleRow = await getAgentTaskByToken("tok-del");
    await completeAgentTask("tok-del");

    const agent = await getAgent("remoteagent");
    await deliverTask("tok-del", staleRow!, agent!, hitlTask("req-race"));

    expect(asked()).toHaveLength(0);
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe("completed");
    // And the request is closed, not left `awaiting` for the expiry sweep to send
    // a timeout onto a task that is already over.
    expect((await getHitlForm("req-race"))?.status).toBe("canceled");
  });

  it("asks a second prompt while the first is open, each its own form", async () => {
    // Asked while the agent works: shown at once, and the clock keeps running.
    await deliver(
      hitlTask("req-first", { state: TaskState.TASK_STATE_WORKING })
    );
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe("pending");

    // Asked once it is idle: shown, and the row parks.
    await deliver(hitlTask("req-second"));

    expect((await getHitlForm("req-first"))?.status).toBe("awaiting");
    expect((await getHitlForm("req-second"))?.status).toBe("awaiting");
    expect(asked().map((p) => p.form.requestId)).toEqual([
      "req-first",
      "req-second"
    ]);
    expect(updated()).toHaveLength(0);
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe(
      "awaiting-input"
    );
  });

  it("parks on input-required without a HITL DataPart, delivering its prose as a reply", async () => {
    await deliver(hitlTask("req-none", { withDataPart: false }));

    // Delivered as a normal reply, with no form behind it: whoever answers
    // replies in the thread, which joins the task.
    expect(asked()).toHaveLength(0);
    expect(delivered()).toHaveLength(1);
    expect(await getHitlForm("req-none")).toBeNull();
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe(
      "awaiting-input"
    );
  });

  it("parks on an input-required with nothing to say, delivering nothing", async () => {
    await deliver(
      makeSnapshot({
        id: "task-1",
        state: TaskState.TASK_STATE_INPUT_REQUIRED,
        text: "",
        messageId: "idle-1"
      })
    );

    expect(delivered()).toHaveLength(0);
    expect(asked()).toHaveLength(0);
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe(
      "awaiting-input"
    );
  });

  it("parks once a form it already showed comes back on input-required", async () => {
    await deliver(
      hitlTask("req-again", {
        state: TaskState.TASK_STATE_WORKING,
        messageId: "w-ask"
      })
    );
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe("pending");

    await deliver(hitlTask("req-again", { messageId: "w-idle" }));

    expect(asked()).toHaveLength(1);
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe(
      "awaiting-input"
    );
  });

  it("does not park again on an input-required redelivered after the task resumed", async () => {
    const idle = makeSnapshot({
      id: "task-1",
      state: TaskState.TASK_STATE_INPUT_REQUIRED,
      text: "",
      messageId: "idle-again"
    });
    await deliver(idle);
    // An answer or a joined message resumed it.
    expect(await resumeFromInput("tok-del")).toBe("Ev1");

    await deliver(idle);

    expect((await getAgentTaskByToken("tok-del"))?.status).toBe("pending");
  });

  it("closes a prompt whose task ended while it was being shown", async () => {
    // The task's final status lands mid-ask, before the prompt has an id the
    // closing could update.
    const ask = channel.askHuman.bind(channel);
    channel.askHuman = async (ref, form) => {
      await closeOpenHitlPrompts("tok-del", "closed");
      await completeAgentTask("tok-del");
      return ask(ref, form);
    };

    await deliver(hitlTask("req-raced"));

    expect((await getHitlForm("req-raced"))?.status).toBe("canceled");
    const updates = updated();
    expect(updates).toHaveLength(1);
    expect(updates[0].form.promptId).toBe("prompt-1");
    expect(updates[0].state).toBe("closed");
  });

  it("ends the budget's leg where it parks", async () => {
    await deliver(hitlTask("req-leg"));

    expect(
      channel.calls
        .filter((c) => c.method === "taskLedgerChanged")
        .map((c) => c.args)
    ).toEqual([["Ev1", {}]]);
  });

  it("keeps a parked row parked through a late progress line", async () => {
    await deliver(hitlTask("req-parked"));

    // Written while the agent still worked, delivered after it went idle.
    await deliver(
      makeSnapshot({
        id: "task-1",
        state: TaskState.TASK_STATE_WORKING,
        text: "Reading the logs.",
        messageId: "w-late"
      })
    );

    expect(delivered()).toHaveLength(0);
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe(
      "awaiting-input"
    );
    expect((await getHitlForm("req-parked"))?.status).toBe("awaiting");
  });
});

/**
 * The question is addressed to the person who asked for the work: core hands
 * the channel whoever started the task, from the trusted channel event's user
 * id carried on the task row since dispatch, never from the agent's own form.
 * How it addresses them (a mention, a notification) is the channel's.
 */
describe("deliverTask: a prompt names whoever started the task", () => {
  it.each([
    ["an approval", approvalTask, "req-ap-1"],
    ["an ask", hitlTask, "req-ask-1"]
  ])("hands the channel the starter for %s", async (_what, task, requestId) => {
    await deliver(task(requestId));

    expect(asked()).toHaveLength(1);
    expect(asked()[0].form.startedBy).toBe(STARTER);
    expect((await getHitlForm(requestId))?.status).toBe("awaiting");
  });

  /**
   * Deliver `task` for a row nobody started, and assert the prompt is still
   * asked, handing the channel the row's sentinel, which names no person.
   */
  async function deliverUnstarted(
    token: string,
    requestId: string,
    sentinel: string,
    task: (requestId: string) => TaskSnapshot = approvalTask
  ): Promise<void> {
    const row = await getAgentTaskByToken(token);
    // Never a null, whichever way nobody started it.
    expect(row?.startedBy).toBe(sentinel);

    const agent = await getAgent("remoteagent");
    await deliverTask(token, row!, agent!, task(requestId));

    expect(asked()).toHaveLength(1);
    expect(asked()[0].form.requestId).toBe(requestId);
    expect(asked()[0].form.startedBy).toBe(sentinel);
    expect((await getHitlForm(requestId))?.status).toBe("awaiting");
    expect((await getAgentTaskByToken(token))?.status).toBe("awaiting-input");
  }

  it("asks for a row from before the column, with its sentinel", async () => {
    // A row as the gate's started-by rebuild left the ones written before
    // the column: the sentinel it backfilled with, written here as raw SQL
    // because the types make it unrepresentable through `createAgentTask`.
    await env.DB.prepare(
      `INSERT INTO agent_tasks (token, task_id, agent_name, channel_id, message_id, reply_thread_id, thread_key, event_id, started_by, context_id)
       VALUES ('tok-legacy', 'task-1', 'remoteagent', 'C1', '1700.1', '1700.1', '1700.1', 'Ev-legacy', ?, 'ctx-1')`
    )
      .bind(STARTED_BY_UNKNOWN)
      .run();

    await deliverUnstarted("tok-legacy", "req-ap-legacy", STARTED_BY_UNKNOWN);
  });

  it.each([
    ["the approval", approvalTask, "req-ap-feed"],
    ["an ask", hitlTask, "req-ask-feed"]
  ])(
    "asks %s for a feed turn no person started",
    async (_what, task, requestId) => {
      await createAgentTask({
        token: "tok-feed",
        taskId: "task-1",
        agentName: "remoteagent",
        channelId: "C1",
        messageId: "1700.1",
        replyThreadId: "1700.1",
        threadKey: "1700.1",
        eventId: "Ev-feed",
        startedBy: STARTED_BY_PROCESS,
        contextId: "ctx-1"
      });

      await deliverUnstarted("tok-feed", requestId, STARTED_BY_PROCESS, task);
    }
  );

  it("still names the starter after somebody else answered an earlier approval", async () => {
    await deliver(approvalTask("req-ap-first"));

    // The two writes the answer path makes on this task row: somebody other than
    // the starter claims the answer, and the continuation un-parks the row so
    // the resumed turn's callbacks are honored.
    await claimHitlAnswer("req-ap-first", {
      answeredBy: OTHER,
      answers: { q1: { optionIds: [HITL_APPROVE_OPTION_ID] } }
    });
    expect(await resumeFromInput("tok-del")).toBe("Ev1");

    await deliver(approvalTask("req-ap-second"));

    const prompts = asked();
    expect(prompts).toHaveLength(2);
    expect(prompts[1].form.startedBy).toBe(STARTER);
    // The stored value is the original one, not the answerer's.
    expect((await getAgentTaskByToken("tok-del"))?.startedBy).toBe(STARTER);
  });
});

describe("deliverTask: a final status closes the task's open prompt", () => {
  it.each([
    ["completed", TaskState.TASK_STATE_COMPLETED],
    ["failed", TaskState.TASK_STATE_FAILED],
    ["canceled", TaskState.TASK_STATE_CANCELED],
    ["rejected", TaskState.TASK_STATE_REJECTED]
  ])("closes it when %s", async (_label, state) => {
    await deliver(hitlTask("req-final"));

    // The agent stopped waiting on the question and ended the task itself.
    await deliver(
      makeSnapshot({ id: "task-1", state, text: "Gave up.", messageId: "f1" })
    );

    expect((await getHitlForm("req-final"))?.status).toBe("canceled");
    const updates = updated();
    expect(updates).toHaveLength(1);
    expect(updates[0].form.promptId).toBe("prompt-1");
    expect(updates[0].form.requestId).toBe("req-final");
    expect(updates[0].state).toBe("closed");
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe("completed");
  });

  it("closes it before the task goes terminal, so a failed reply is retried", async () => {
    await deliver(hitlTask("req-retry"));
    const final = makeSnapshot({
      id: "task-1",
      state: TaskState.TASK_STATE_FAILED,
      text: "No answer came.",
      messageId: "f1"
    });

    // The final reply fails to post, so the delivery throws with the row still
    // open, which is what lets the agent's retry through the boundary at all.
    channel.failing.add("deliver");
    await expect(deliver(final)).rejects.toThrow();
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe(
      "awaiting-input"
    );
    expect((await getHitlForm("req-retry"))?.status).toBe("canceled");

    // The retry posts the reply and completes, without updating the prompt again.
    channel.failing.delete("deliver");
    await deliver(final);
    expect(updated()).toHaveLength(1);
    expect((await getAgentTaskByToken("tok-del"))?.status).toBe("completed");
  });

  it("leaves the prompt open on an update that is not final", async () => {
    await deliver(hitlTask("req-open"));

    await deliver(
      makeSnapshot({
        id: "task-1",
        state: TaskState.TASK_STATE_WORKING,
        text: "Still thinking.",
        messageId: "w1"
      })
    );

    expect((await getHitlForm("req-open"))?.status).toBe("awaiting");
    expect(updated()).toHaveLength(0);
  });
});
