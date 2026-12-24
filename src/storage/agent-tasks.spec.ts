import { describe, it, expect, beforeEach } from "vitest";
import { registerAgent } from "./agents.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  getOpenAgentTaskInThread,
  getPendingAgentTasksByMessage,
  completeAgentTask,
  recordReceivedMessageId,
  updateAgentTaskTaskId,
  markCancelRequested,
  markAgentTaskCanceled,
  suspendForInput,
  isTerminalTaskStatus,
  getPendingAgentTasksByEventId,
  getPendingAgentTasksWithDeadlinesByEventId,
  deleteAgentTask,
  sweepStaleAgentTasks,
  type CreateAgentTaskInput
} from "./agent-tasks.js";
import {
  cancelHitlForm,
  claimHitlAnswer,
  createHitlForm
} from "./hitl-forms.js";
import {
  TEST_GATE_OPTIONS,
  installTestAdapter,
  registrySql,
  useStorageReset
} from "../testing/index.js";
import { choiceForm } from "../../test/helpers/hitl.js";

useStorageReset();

// The models read the installed gate: `sanitizeName` on every display-name
// write, and the default task deadline and retention from its options.
beforeEach(() => {
  installTestAdapter();
});

const DEFAULT_TASK_DEADLINE_SECONDS =
  TEST_GATE_OPTIONS.defaultTaskDeadlineSeconds;

// A task's agent is a foreign key; seed a real agent so inserts satisfy it.
beforeEach(async () => {
  await registerAgent({
    name: "remoteagent",
    kind: "remote",
    a2aEndpoint: "https://agent.example.com/a2a",
    tenantId: "main",
    notifyOn: "mention"
  });
});

function input(token: string, over: Partial<CreateAgentTaskInput> = {}) {
  return {
    token,
    taskId: "task-1",
    agentName: "remoteagent",
    channelId: "C1",
    messageId: "1700.1",
    replyThreadId: null,
    threadKey: "1700.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "agent=remote%3Aremoteagent&channel=C1",
    ...over
  } satisfies CreateAgentTaskInput;
}

describe("agent-tasks model", () => {
  it("creates and reads a pending task", async () => {
    await createAgentTask(input("tok-a"));
    const row = await getAgentTaskByToken("tok-a");
    expect(row).not.toBeNull();
    expect(row?.status).toBe("pending");
    expect(row?.channelId).toBe("C1");
    expect(row?.replyThreadId).toBeNull();
    expect(row?.threadKey).toBe("1700.1");
    // Who started it, for the approval prompts its agent may raise later.
    expect(row?.startedBy).toBe("U1");
  });

  // message_id is a stop's only lookup key (a stop names just the message it
  // was put on), so a NULL would make the row permanently uncancelable. Pinned
  // at the DB level via raw SQL: the types make it unrepresentable
  // through createAgentTask.
  it("rejects a task row without a message_id", async () => {
    await expect(
      registrySql(
        "INSERT INTO da_agent_tasks (token, agent_name, channel_id, thread_key, event_id, started_by) VALUES ('tok-null-id', 'remoteagent', 'C1', '1700.1', 'Ev1', 'U1')"
      )
    ).rejects.toThrow(/NOT NULL.*message_id/i);
  });

  // thread_key is what a later message is matched against to join the task, so
  // a row without one could never be joined. Required with no default, like
  // started_by below.
  it("rejects a task row without a thread_key", async () => {
    await expect(
      registrySql(
        "INSERT INTO da_agent_tasks (token, agent_name, channel_id, message_id, event_id, started_by, context_id) VALUES ('tok-null-key', 'remoteagent', 'C1', '1700.1', 'Ev1', 'U1', 'ctx-1')"
      )
    ).rejects.toThrow(/NOT NULL.*thread_key/i);
  });

  // started_by is NOT NULL with no default, so every row answers "who asked for
  // this?" and no reader has to decide what a missing answer means. Both halves
  // are pinned at the DB level and both are unrepresentable through
  // `createAgentTask`, whose input requires the field: an insert that omits the
  // column has nothing to fall back on, and an explicit NULL is refused too.
  it.each([
    [
      "omits started_by",
      `INSERT INTO da_agent_tasks (token, agent_name, channel_id, message_id, thread_key, event_id)
       VALUES ('tok-omitted-starter', 'remoteagent', 'C1', '1700.1', '1700.1', 'Ev1')`
    ],
    [
      "nulls started_by",
      `INSERT INTO da_agent_tasks (token, agent_name, channel_id, message_id, thread_key, event_id, started_by)
       VALUES ('tok-null-starter', 'remoteagent', 'C1', '1700.1', '1700.1', 'Ev1', NULL)`
    ]
  ])("rejects a task row that %s", async (_what, sql) => {
    await expect(registrySql(sql)).rejects.toThrow(/NOT NULL.*started_by/i);
  });

  it("is idempotent on the token PK (no throw, no clobber)", async () => {
    await createAgentTask(input("tok-b", { channelId: "C1" }));
    // A retry with a different payload must not overwrite the original row.
    await createAgentTask(input("tok-b", { channelId: "C_OTHER" }));
    const row = await getAgentTaskByToken("tok-b");
    expect(row?.channelId).toBe("C1");
  });

  it("completes exactly once (idempotency signal)", async () => {
    await createAgentTask(input("tok-c"));
    expect(await completeAgentTask("tok-c")).toBe(true);
    // Second flip is a no-op — the row is already completed.
    expect(await completeAgentTask("tok-c")).toBe(false);
    const row = await getAgentTaskByToken("tok-c");
    expect(row?.status).toBe("completed");
    expect(row?.completedAt).not.toBeNull();
  });

  it("backfills the remote task id on a pending row, not a completed one", async () => {
    await createAgentTask(input("tok-upd", { taskId: null }));
    await updateAgentTaskTaskId("tok-upd", "task-remote-9");
    expect((await getAgentTaskByToken("tok-upd"))?.taskId).toBe(
      "task-remote-9"
    );

    // Once completed, the callback owns the row — a late backfill must not touch it.
    expect(await completeAgentTask("tok-upd")).toBe(true);
    await updateAgentTaskTaskId("tok-upd", "task-remote-late");
    expect((await getAgentTaskByToken("tok-upd"))?.taskId).toBe(
      "task-remote-9"
    );
  });

  it("deletes a row by token, and is a no-op on an unknown token", async () => {
    await createAgentTask(input("tok-del"));
    expect(await getAgentTaskByToken("tok-del")).not.toBeNull();
    await deleteAgentTask("tok-del");
    expect(await getAgentTaskByToken("tok-del")).toBeNull();
    // Deleting a token that was never written (or already gone) must not throw.
    await expect(deleteAgentTask("tok-nope")).resolves.toBeUndefined();
  });

  it("sweeps only rows older than the cutoff", async () => {
    await createAgentTask(input("tok-d"));
    // Fresh rows survive a 24h sweep...
    expect(await sweepStaleAgentTasks(24 * 60 * 60)).toBe(0);
    expect(await getAgentTaskByToken("tok-d")).not.toBeNull();
    // ...but a negative window (cutoff in the future) collects everything.
    expect(await sweepStaleAgentTasks(-10)).toBeGreaterThanOrEqual(1);
    expect(await getAgentTaskByToken("tok-d")).toBeNull();
  });

  describe("sweeping a task that asked a person something", () => {
    // The tightest pair the startup check accepts: a prompt lives an hour, a
    // task row a minute longer. The task's clock starts when it does, the
    // prompt's when it is shown, so a prompt shown late outlives the row.
    const TTL = 60 * 60;
    const RETENTION = 61 * 60;

    /** A task that started `secondsAgo`, and has only now shown a prompt. */
    async function oldTaskWithFreshPrompt(token: string, requestId: string) {
      await createAgentTask(input(token));
      await registrySql(
        "UPDATE da_agent_tasks SET created_at = unixepoch() - ? WHERE token = ?",
        RETENTION + 60,
        token
      );
      await createHitlForm({
        requestId,
        token,
        taskId: "task-1",
        contextId: "ctx-1",
        agentName: "remoteagent",
        channelId: "C1",
        replyThreadId: null,
        request: choiceForm(requestId),
        deadlineAt: Math.floor(Date.now() / 1000) + TTL
      });
    }

    it("keeps the row while the prompt is open, however old the task", async () => {
      await oldTaskWithFreshPrompt("tok-open", "req-open");
      // Without the prompt the same row goes.
      await createAgentTask(input("tok-plain", { eventId: "Ev2" }));
      await registrySql(
        "UPDATE da_agent_tasks SET created_at = unixepoch() - ? WHERE token = ?",
        RETENTION + 60,
        "tok-plain"
      );

      expect(await sweepStaleAgentTasks(RETENTION)).toBe(1);
      expect(await getAgentTaskByToken("tok-open")).not.toBeNull();
      expect(await getAgentTaskByToken("tok-plain")).toBeNull();
    });

    it("keeps the row once the prompt is answered, for the agent's reply to land on", async () => {
      await oldTaskWithFreshPrompt("tok-ans", "req-ans");
      await claimHitlAnswer("req-ans", {
        answeredBy: "U1",
        answers: { q1: { optionIds: ["approve"] } }
      });

      expect(await sweepStaleAgentTasks(RETENTION)).toBe(0);
      expect(await getAgentTaskByToken("tok-ans")).not.toBeNull();

      // A retention after the answer, nothing is owed to the row any more.
      await registrySql(
        "UPDATE da_hitl_forms SET answered_at = unixepoch() - ? WHERE request_id = ?",
        RETENTION + 60,
        "req-ans"
      );
      expect(await sweepStaleAgentTasks(RETENTION)).toBe(1);
      expect(await getAgentTaskByToken("tok-ans")).toBeNull();
    });

    it("sweeps the row once its prompt closed without an answer", async () => {
      await oldTaskWithFreshPrompt("tok-closed", "req-closed");
      await cancelHitlForm("req-closed");

      expect(await sweepStaleAgentTasks(RETENTION)).toBe(1);
      expect(await getAgentTaskByToken("tok-closed")).toBeNull();
    });
  });

  describe("recordReceivedMessageId", () => {
    it("returns true and records the id on first call", async () => {
      await createAgentTask(input("tok-rid-a"));
      expect(await recordReceivedMessageId("tok-rid-a", "msg-1")).toBe(true);
      const row = await getAgentTaskByToken("tok-rid-a");
      expect(row?.receivedMessageIds).toContain("msg-1");
    });

    it("returns false and does not duplicate on a repeated id (idempotent)", async () => {
      await createAgentTask(input("tok-rid-b"));
      expect(await recordReceivedMessageId("tok-rid-b", "msg-1")).toBe(true);
      expect(await recordReceivedMessageId("tok-rid-b", "msg-1")).toBe(false);
      const row = await getAgentTaskByToken("tok-rid-b");
      // Exactly one occurrence in the stored string.
      expect(row?.receivedMessageIds?.split("msg-1").length).toBe(2);
    });

    it("accumulates multiple distinct ids", async () => {
      await createAgentTask(input("tok-rid-c"));
      expect(await recordReceivedMessageId("tok-rid-c", "msg-1")).toBe(true);
      expect(await recordReceivedMessageId("tok-rid-c", "msg-2")).toBe(true);
      expect(await recordReceivedMessageId("tok-rid-c", "msg-3")).toBe(true);
      const row = await getAgentTaskByToken("tok-rid-c");
      expect(row?.receivedMessageIds).toContain("msg-1");
      expect(row?.receivedMessageIds).toContain("msg-2");
      expect(row?.receivedMessageIds).toContain("msg-3");
    });

    it("does not match a substring as a duplicate (msg-1 vs msg-10)", async () => {
      await createAgentTask(input("tok-rid-d"));
      expect(await recordReceivedMessageId("tok-rid-d", "msg-1")).toBe(true);
      // msg-10 must be treated as a new id, not a duplicate of msg-1.
      expect(await recordReceivedMessageId("tok-rid-d", "msg-10")).toBe(true);
    });

    it("treats LIKE metacharacters in the id literally, not as wildcards", async () => {
      await createAgentTask(input("tok-rid-wild"));
      // Store a concrete id, then push a distinct id whose `_`/`%` would be
      // wildcards under a LIKE membership test and falsely match it — dropping
      // a genuine update. With an exact (instr) check both must be recorded.
      expect(await recordReceivedMessageId("tok-rid-wild", "msg-1")).toBe(true);
      expect(await recordReceivedMessageId("tok-rid-wild", "msg-_")).toBe(true);
      expect(await recordReceivedMessageId("tok-rid-wild", "%")).toBe(true);
      // And each remains idempotent on its own literal value.
      expect(await recordReceivedMessageId("tok-rid-wild", "msg-_")).toBe(
        false
      );
      expect(await recordReceivedMessageId("tok-rid-wild", "%")).toBe(false);
    });

    it("strips commas and whitespace from the id before storing/matching", async () => {
      await createAgentTask(input("tok-rid-comma"));
      // The comma is the set delimiter (a raw one would corrupt membership) and
      // whitespace is meaningless in an opaque id, so both are removed: `a, b`
      // is recorded as `ab` and a later `ab` is deduped against it.
      expect(await recordReceivedMessageId("tok-rid-comma", "a, b")).toBe(true);
      const row = await getAgentTaskByToken("tok-rid-comma");
      expect(row?.receivedMessageIds).toBe("ab");
      expect(await recordReceivedMessageId("tok-rid-comma", "ab")).toBe(false);
    });

    it("returns false for a completed task", async () => {
      await createAgentTask(input("tok-rid-e"));
      await completeAgentTask("tok-rid-e");
      expect(await recordReceivedMessageId("tok-rid-e", "msg-1")).toBe(false);
    });

    it("returns false for an unknown token", async () => {
      expect(await recordReceivedMessageId("tok-nope", "msg-1")).toBe(false);
    });
  });

  describe("getPendingAgentTasksByMessage", () => {
    it("returns every pending task of a trigger message's fan-out", async () => {
      await createAgentTask(
        input("fan-a", { channelId: "C9", messageId: "1800.1" })
      );
      await createAgentTask(
        input("fan-b", { channelId: "C9", messageId: "1800.1" })
      );
      const rows = await getPendingAgentTasksByMessage("C9", "1800.1");
      expect(rows.map((r) => r.token).sort()).toEqual(["fan-a", "fan-b"]);
    });

    it("excludes completed tasks and other channels and messages", async () => {
      await createAgentTask(
        input("keep", { channelId: "C9", messageId: "1800.2" })
      );
      await createAgentTask(
        input("done", { channelId: "C9", messageId: "1800.2" })
      );
      await completeAgentTask("done");
      await createAgentTask(
        input("other-id", { channelId: "C9", messageId: "1800.9" })
      );
      await createAgentTask(
        input("other-ch", { channelId: "C_OTHER", messageId: "1800.2" })
      );
      const rows = await getPendingAgentTasksByMessage("C9", "1800.2");
      expect(rows.map((r) => r.token)).toEqual(["keep"]);
    });
  });

  describe("getPendingAgentTasksWithDeadlinesByEventId", () => {
    it("pairs each non-terminal task with its own agent's leg budget", async () => {
      // One agent on the gate default, one that was registered with its own.
      await registerAgent({
        name: "slowagent",
        kind: "remote",
        a2aEndpoint: "https://slow.example.com/a2a",
        tenantId: "main",
        notifyOn: "mention",
        taskDeadlineSeconds: 7200
      });
      await createAgentTask(input("dl-live", { eventId: "EvDl" }));
      await createAgentTask(input("dl-parked", { eventId: "EvDl" }));
      await suspendForInput("dl-parked");
      await createAgentTask(input("dl-done", { eventId: "EvDl" }));
      await completeAgentTask("dl-done");
      await createAgentTask(
        input("dl-slow", { eventId: "EvDl", agentName: "slowagent" })
      );

      const rows = await getPendingAgentTasksWithDeadlinesByEventId("EvDl");
      // Exactly the set the un-joined read returns — a parked task is still in
      // flight, a completed one is not, and the join drops neither nor invents one.
      const plain = await getPendingAgentTasksByEventId("EvDl");
      expect(rows.map((r) => r.task.token).sort()).toEqual(
        plain.map((r) => r.token).sort()
      );
      expect(rows.map((r) => r.task.token).sort()).toEqual([
        "dl-live",
        "dl-parked",
        "dl-slow"
      ]);

      const budgets = new Map(
        rows.map((r) => [r.task.token, r.deadlineSeconds])
      );
      expect(budgets.get("dl-live")).toBe(DEFAULT_TASK_DEADLINE_SECONDS);
      expect(budgets.get("dl-parked")).toBe(DEFAULT_TASK_DEADLINE_SECONDS);
      expect(budgets.get("dl-slow")).toBe(7200);
    });
  });

  describe("cancel handshake (markCancelRequested / updateAgentTaskTaskId)", () => {
    it("markCancelRequested returns the taskId when the accept already committed", async () => {
      await createAgentTask(input("mc-a", { taskId: "task-x" }));
      const res = await markCancelRequested("mc-a");
      expect(res).toEqual({ matched: true, taskId: "task-x" });
      expect((await getAgentTaskByToken("mc-a"))?.cancelRequested).toBe(1);
    });

    it("markCancelRequested records intent (null taskId) before the accept", async () => {
      await createAgentTask(input("mc-b", { taskId: null }));
      const res = await markCancelRequested("mc-b");
      expect(res).toEqual({ matched: true, taskId: null });
      expect((await getAgentTaskByToken("mc-b"))?.cancelRequested).toBe(1);
    });

    it("markCancelRequested is a no-op (matched:false) on a completed/unknown row", async () => {
      await createAgentTask(input("mc-c"));
      await completeAgentTask("mc-c");
      expect(await markCancelRequested("mc-c")).toEqual({
        matched: false,
        taskId: null
      });
      expect(await markCancelRequested("mc-nope")).toEqual({
        matched: false,
        taskId: null
      });
    });

    it("both reach a task its agent parked before the accept returned", async () => {
      // Parked is not over: without its id, no stop could reach the agent, and
      // the next message would start a second task beside this one.
      await createAgentTask(input("parked", { taskId: null }));
      await suspendForInput("parked");
      expect(await updateAgentTaskTaskId("parked", "task-p")).toBe(false);
      expect(await markCancelRequested("parked")).toEqual({
        matched: true,
        taskId: "task-p"
      });
    });

    it("updateAgentTaskTaskId reports a stop that landed during the send", async () => {
      // No stop yet → backfills and reports false.
      await createAgentTask(input("upd-clean", { taskId: null }));
      expect(await updateAgentTaskTaskId("upd-clean", "task-1")).toBe(false);

      // Stop recorded first (accept-then-tap handshake) → reports true.
      await createAgentTask(input("upd-stop", { taskId: null }));
      await markCancelRequested("upd-stop");
      expect(await updateAgentTaskTaskId("upd-stop", "task-2")).toBe(true);
    });
  });
  describe("terminal states", () => {
    it("markAgentTaskCanceled terminalizes a pending row, once", async () => {
      await createAgentTask(input("cx-a"));
      expect(await markAgentTaskCanceled("cx-a")).toBe(true);
      const row = await getAgentTaskByToken("cx-a");
      expect(row?.status).toBe("canceled");
      expect(row?.completedAt).toBeTruthy();
      // Idempotent: a replayed cancel flips nothing and reports it.
      expect(await markAgentTaskCanceled("cx-a")).toBe(false);
    });

    it("cancels a task parked on a human prompt", async () => {
      // A 🛑 must still reach a task waiting on an answer, so `awaiting-input` is
      // not terminal and stays cancelable.
      await createAgentTask(input("cx-park"));
      await suspendForInput("cx-park");
      expect(await markAgentTaskCanceled("cx-park")).toBe(true);
      expect((await getAgentTaskByToken("cx-park"))?.status).toBe("canceled");
    });

    it("never reopens a terminal row", async () => {
      // The invariant behind dropping late callbacks: once the gate has given
      // up on a task, a reply arriving afterwards cannot resurrect it.
      await createAgentTask(input("cx-b"));
      await markAgentTaskCanceled("cx-b");
      expect(await completeAgentTask("cx-b")).toBe(false);
      expect((await getAgentTaskByToken("cx-b"))?.status).toBe("canceled");

      await createAgentTask(input("cx-c"));
      await completeAgentTask("cx-c");
      expect(await markAgentTaskCanceled("cx-c")).toBe(false);
      expect((await getAgentTaskByToken("cx-c"))?.status).toBe("completed");
    });

    it("excludes every terminal status from the pending lookups", async () => {
      await createAgentTask(input("cx-done", { eventId: "EvTerm" }));
      await createAgentTask(input("cx-stop", { eventId: "EvTerm" }));
      await createAgentTask(input("cx-live", { eventId: "EvTerm" }));
      await completeAgentTask("cx-done");
      await markAgentTaskCanceled("cx-stop");

      const byEvent = await getPendingAgentTasksByEventId("EvTerm");
      expect(byEvent.map((r) => r.token)).toEqual(["cx-live"]);

      const byMessage = await getPendingAgentTasksByMessage("C1", "1700.1");
      expect(byMessage.map((r) => r.token)).toContain("cx-live");
      expect(byMessage.map((r) => r.token)).not.toContain("cx-done");
      expect(byMessage.map((r) => r.token)).not.toContain("cx-stop");
    });

    it("classifies which statuses are over", () => {
      expect(isTerminalTaskStatus("completed")).toBe(true);
      expect(isTerminalTaskStatus("canceled")).toBe(true);
      expect(isTerminalTaskStatus("pending")).toBe(false);
      // Parked is *not* terminal: the fan-out stays undrained and the 🛑 alive.
      expect(isTerminalTaskStatus("awaiting-input")).toBe(false);
    });
  });
});

describe("getOpenAgentTaskInThread", () => {
  it("finds a task by the thread key it was recorded with", async () => {
    await createAgentTask(
      input("t-reply", {
        messageId: "1700.2",
        replyThreadId: "1700.1",
        threadKey: "1700.1"
      })
    );
    expect(
      (await getOpenAgentTaskInThread("remoteagent", "C1", "1700.1"))?.token
    ).toBe("t-reply");
  });

  it("finds a task a top-level message started by that message's key", async () => {
    // It replies at channel level, so the adapter keyed the conversation by the
    // message, which is the thread a reply under that message is in.
    await createAgentTask(
      input("t-top", {
        messageId: "1700.1",
        replyThreadId: null,
        threadKey: "1700.1"
      })
    );
    expect(
      (await getOpenAgentTaskInThread("remoteagent", "C1", "1700.1"))?.token
    ).toBe("t-top");
  });

  it("matches the stored key alone, whatever the message and reply thread are", async () => {
    // On a platform with no threads every message of a chat is keyed alike, and
    // the answer goes at its top level: the key is neither the message nor a reply
    // thread, and neither of those finds the task.
    await createAgentTask(
      input("t-chat", {
        messageId: "m-1",
        replyThreadId: null,
        threadKey: "chat-a"
      })
    );
    expect(
      (await getOpenAgentTaskInThread("remoteagent", "C1", "chat-a"))?.token
    ).toBe("t-chat");
    expect(
      await getOpenAgentTaskInThread("remoteagent", "C1", "m-1")
    ).toBeNull();
  });

  it("passes over a task that has ended, another channel's and another agent's", async () => {
    await registerAgent({
      name: "otheragent",
      kind: "remote",
      a2aEndpoint: "https://agent.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    await createAgentTask(input("t-done"));
    await completeAgentTask("t-done");
    await createAgentTask(input("t-elsewhere", { channelId: "C2" }));
    await createAgentTask(input("t-other", { agentName: "otheragent" }));
    expect(
      await getOpenAgentTaskInThread("remoteagent", "C1", "1700.1")
    ).toBeNull();
  });

  it("counts a parked task as open", async () => {
    await createAgentTask(input("t-parked"));
    await suspendForInput("t-parked");
    expect(
      (await getOpenAgentTaskInThread("remoteagent", "C1", "1700.1"))?.status
    ).toBe("awaiting-input");
  });
});
