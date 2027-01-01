import { describe, it, expect, beforeEach } from "vitest";
import { registerAgent, updateAgent } from "./agents.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  getOpenAgentTaskInThread,
  getPendingAgentTasksByMessage,
  completeAgentTask,
  recordReceivedMessageId,
  updateAgentTaskTaskId,
  expireAgentTasks,
  expiryHandled,
  findOrCreateAgentTask,
  getRejectedAgentTasks,
  recordAgentTaskError,
  resumeFromInput,
  rejectionReported,
  stopMessage,
  markAgentTaskCanceled,
  suspendForInput,
  isTerminalTaskStatus,
  startsAnyTask,
  sweepStaleAgentTasks,
  type CreateAgentTaskInput
} from "./agent-tasks.js";
import {
  cancelHitlForm,
  claimHitlAnswer,
  createHitlForm,
  getHitlForm
} from "./hitl-forms.js";
import {
  choiceForm,
  registrySql,
  TEST_GATE_OPTIONS,
  useStorageReset
} from "../testing/index.js";
import { installTestAdapter } from "../../test/helpers/adapter.js";

useStorageReset();

// The models read the installed gate: `sanitize` on every display-name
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

  it("sweeps only rows older than the cutoff", async () => {
    await createAgentTask(input("tok-d"));
    await completeAgentTask("tok-d");
    // Fresh rows survive a 24h sweep...
    expect(await sweepStaleAgentTasks(24 * 60 * 60)).toBe(0);
    expect(await getAgentTaskByToken("tok-d")).not.toBeNull();
    // ...but a negative window (cutoff in the future) collects everything.
    expect(await sweepStaleAgentTasks(-10)).toBeGreaterThanOrEqual(1);
    expect(await getAgentTaskByToken("tok-d")).toBeNull();
  });

  it("keeps the row of a task still working, however old, until it is over", async () => {
    // An agent's deadline can be longer than the retention.
    const DAY = 24 * 60 * 60;
    await updateAgent("remoteagent", { taskDeadlineSeconds: 3 * DAY });
    await createAgentTask(input("tok-long"));
    await registrySql(
      `UPDATE da_agent_tasks SET created_at = created_at - ${2 * DAY},
         expires_at = expires_at - ${2 * DAY}`
    );

    expect(await sweepStaleAgentTasks(DAY)).toBe(0);
    expect(await completeAgentTask("tok-long")).toBe(true);
    expect(await sweepStaleAgentTasks(DAY)).toBe(1);
  });

  describe("sweeping a task that asked a person something", () => {
    // The tightest pair the startup check accepts: a prompt lives an hour, a
    // task row a minute longer. The task's clock starts when it does, the
    // prompt's when it is shown, so a prompt shown late outlives the row.
    const TTL = 60 * 60;
    const RETENTION = 61 * 60;

    /** A task older than the retention, parked on a prompt shown only now. */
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
      await suspendForInput(token);
    }

    it("keeps the row while the prompt is open, however old the task", async () => {
      await oldTaskWithFreshPrompt("tok-open", "req-open");
      // Without the prompt the same row goes.
      await createAgentTask(input("tok-plain", { eventId: "Ev2" }));
      await suspendForInput("tok-plain");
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
      // And the prompt with it: nothing could be done with its answer.
      expect(await getHitlForm("req-closed")).toBeNull();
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

  describe("a stop and the accept that names the task", () => {
    // Two statements the table serializes: whichever comes second sees what the
    // first wrote, and it is the one that asks the agent to stop.
    it("gives the stop the task's id, when the accept came first", async () => {
      await createAgentTask(input("acc-first", { taskId: null }));
      expect(await updateAgentTaskTaskId("acc-first", "task-1")).toBe(false);
      expect(await markAgentTaskCanceled("acc-first")).toMatchObject({
        taskId: "task-1"
      });
    });

    it("tells the accept of the stop, when the stop came first", async () => {
      await createAgentTask(input("stop-first", { taskId: null }));
      expect(await markAgentTaskCanceled("stop-first")).toMatchObject({
        taskId: null
      });
      expect(await updateAgentTaskTaskId("stop-first", "task-2")).toBe(true);
      expect(await getAgentTaskByToken("stop-first")).toMatchObject({
        status: "canceled",
        taskId: "task-2"
      });
    });

    it("names a task its agent parked before the accept returned", async () => {
      // Parked is not over: without its id, no stop could reach the agent, and
      // the next message would start a second task beside this one.
      await createAgentTask(input("parked", { taskId: null }));
      await suspendForInput("parked");
      expect(await updateAgentTaskTaskId("parked", "task-p")).toBe(false);
      expect(await markAgentTaskCanceled("parked")).toMatchObject({
        taskId: "task-p"
      });
    });

    it("tells the accept nothing of a task that was answered already", async () => {
      await createAgentTask(input("fast", { taskId: null }));
      await completeAgentTask("fast");
      expect(await updateAgentTaskTaskId("fast", "task-f")).toBe(false);
    });
  });

  describe("a task's deadline", () => {
    /** Let time pass for the ledger, by moving what it recorded into the past. */
    const pass = (seconds: number) =>
      registrySql(
        "UPDATE da_agent_tasks SET expires_at = expires_at - ?, error_due_at = error_due_at - ?",
        seconds,
        seconds
      );
    const left = async (token: string) => {
      const { expiresAt } = (await getAgentTaskByToken(token))!;
      return expiresAt === null
        ? null
        : expiresAt - Math.floor(Date.now() / 1000);
    };
    /** What a clock ticking over between a write and a read can cost. */
    const about = (seconds: number) =>
      expect.toSatisfy(
        (value: number) => value <= seconds && value >= seconds - 5
      ) as number;

    it("is its agent's, as that read when the task was recorded", async () => {
      await createAgentTask(input("dl-default"));
      await updateAgent("remoteagent", { taskDeadlineSeconds: 7200 });
      await createAgentTask(input("dl-own"));

      expect(await getAgentTaskByToken("dl-default")).toMatchObject({
        deadlineSeconds: DEFAULT_TASK_DEADLINE_SECONDS
      });
      expect(await left("dl-default")).toEqual(
        about(DEFAULT_TASK_DEADLINE_SECONDS)
      );
      expect(await left("dl-own")).toEqual(about(7200));
    });

    it("ends the task, and returns it until its stop is handed over", async () => {
      await createAgentTask(input("late"));
      expect(await expireAgentTasks()).toEqual([]);

      await pass(DEFAULT_TASK_DEADLINE_SECONDS + 1);
      const tokens = async () =>
        (await expireAgentTasks()).map(({ token }) => token);
      expect(await tokens()).toEqual(["late"]);
      expect((await getAgentTaskByToken("late"))?.status).toBe("canceled");
      expect(await completeAgentTask("late")).toBe(false);
      expect(await tokens()).toEqual(["late"]);

      await expiryHandled("late");
      expect(await tokens()).toEqual([]);
    });

    it("never ends a task that finished, or that a person stopped", async () => {
      await createAgentTask(input("done"));
      await createAgentTask(input("stopped"));
      await completeAgentTask("done");
      await markAgentTaskCanceled("stopped");

      await pass(DEFAULT_TASK_DEADLINE_SECONDS + 1);
      expect(await expireAgentTasks()).toEqual([]);
    });

    it("stands still while the task is parked, and resumes on what was left", async () => {
      await createAgentTask(input("park"));
      await pass(1000);
      await suspendForInput("park");
      expect(await left("park")).toBeNull();
      expect(await expireAgentTasks()).toEqual([]);

      expect(await resumeFromInput("park")).toBe(true);
      expect(await left("park")).toEqual(
        about(DEFAULT_TASK_DEADLINE_SECONDS - 1000)
      );
      // A message that joins it while it works changes nothing.
      expect(await resumeFromInput("park")).toBe(false);
      expect(await left("park")).toEqual(
        about(DEFAULT_TASK_DEADLINE_SECONDS - 1000)
      );
    });

    it("starts over on a person's answer, parked or not", async () => {
      await createAgentTask(input("ans"));
      await pass(1000);
      await suspendForInput("ans");
      expect(await resumeFromInput("ans", true)).toBe(true);
      expect(await left("ans")).toEqual(about(DEFAULT_TASK_DEADLINE_SECONDS));

      await pass(1000);
      expect(await resumeFromInput("ans", true)).toBe(false);
      expect(await left("ans")).toEqual(about(DEFAULT_TASK_DEADLINE_SECONDS));
    });

    it("never brings back a task that is over", async () => {
      await createAgentTask(input("over"));
      await markAgentTaskCanceled("over");
      expect(await resumeFromInput("over", true)).toBe(false);
      expect((await getAgentTaskByToken("over"))?.status).toBe("canceled");
    });

    it("returns a rejected callback after its sender's retries, until it is reported", async () => {
      await createAgentTask(input("rej"));
      await recordAgentTaskError("rej", "bad signature");
      await recordAgentTaskError("rej", "bad signature again");
      expect(await getRejectedAgentTasks()).toEqual([]);

      await pass(6 * 60);
      const due = [
        expect.objectContaining({
          token: "rej",
          lastError: "bad signature again"
        })
      ];
      expect(await getRejectedAgentTasks()).toEqual(due);
      expect(await getRejectedAgentTasks()).toEqual(due);

      await rejectionReported("rej");
      await recordAgentTaskError("rej", "bad signature, a third time");
      await pass(6 * 60);
      expect(await getRejectedAgentTasks()).toEqual([]);
    });

    it("returns no rejected callback that a later one made good", async () => {
      await createAgentTask(input("rej-made-good"));
      await recordAgentTaskError("rej-made-good", "bad signature");
      await recordReceivedMessageId("rej-made-good", "m1");
      await pass(6 * 60);
      expect(await getRejectedAgentTasks()).toEqual([]);

      // And it was told of nothing, so one rejected from now on is.
      await recordAgentTaskError("rej-made-good", "bad signature again");
      await pass(6 * 60);
      expect(await getRejectedAgentTasks()).toHaveLength(1);
    });

    it("returns no rejected callback of a task that then finished", async () => {
      await createAgentTask(input("rej-ok"));
      await recordAgentTaskError("rej-ok", "bad signature");
      await completeAgentTask("rej-ok");
      await pass(6 * 60);
      expect(await getRejectedAgentTasks()).toEqual([]);
    });
  });

  describe("the task a message is for", () => {
    const thread = { threadKey: "9.0", replyThreadId: "9.0" };

    it("is the one its agent has open in the thread, or a new one", async () => {
      const first = input("first", { ...thread, messageId: "9.1" });
      const second = input("second", { ...thread, messageId: "9.2" });
      const now = Date.now();
      // Together, as two people's messages can be.
      const [a, b] = await Promise.all([
        findOrCreateAgentTask(first, now),
        findOrCreateAgentTask(second, now)
      ]);
      expect([a?.token, b?.token]).toEqual(["first", "first"]);
      expect(await getAgentTaskByToken("second")).toBeNull();

      await completeAgentTask("first");
      expect((await findOrCreateAgentTask(second, now))?.token).toBe("second");
      // Its own row, on a retry, whatever has become of it.
      expect(await findOrCreateAgentTask(first, now)).toMatchObject({
        token: "first",
        status: "completed"
      });
    });

    describe("at a channel's top level", () => {
      // Each is a thread of its own there, in the session `input` names.
      const working = input("working", { messageId: "9.1", threadKey: "9.1" });
      const next = input("next", { messageId: "9.2", threadKey: "9.2" });
      const given = async (message: CreateAgentTaskInput) =>
        (await findOrCreateAgentTask(message, Date.now()))?.token;

      beforeEach(() => createAgentTask(working, Date.now()));

      it("is the one its agent is working on in the same session", async () => {
        expect(await startsAnyTask([next])).toBe(false);
        expect(await given(next)).toBe("working");
        expect(await getAgentTaskByToken("next")).toBeNull();
      });

      it.each([
        ["another session", { contextId: "agent=remote%3Aremoteagent" }],
        ["another place to reply", { replyThreadId: "9.0" }],
        ["another channel", { channelId: "C2" }]
      ])("is a new one in %s", async (_, over) => {
        const elsewhere = { ...next, ...over };
        expect(await startsAnyTask([elsewhere])).toBe(true);
        expect(await given(elsewhere)).toBe("next");
      });

      it("is a new one when that task only waits on a person", async () => {
        await suspendForInput("working");

        expect(await startsAnyTask([next])).toBe(true);
        expect(await given(next)).toBe("next");
      });

      it("is the thread's own task before another in the session", async () => {
        const inThread = input("in-thread", {
          messageId: "8.1",
          threadKey: "8.0"
        });
        await createAgentTask(inThread, Date.now());
        await suspendForInput("in-thread");

        expect(
          await given(input("reply", { messageId: "8.2", threadKey: "8.0" }))
        ).toBe("in-thread");
      });

      it("is looked for by index, however many tasks are kept", async () => {
        const plan = await registrySql(
          `EXPLAIN QUERY PLAN SELECT * FROM da_agent_tasks
           WHERE agent_name = 'remoteagent' AND channel_id = 'C1'
             AND context_id = 'ctx' AND reply_thread_id IS NULL
             AND status = 'pending'
           ORDER BY created_at DESC LIMIT 1`
        );
        expect(JSON.stringify(plan)).toContain("da_agent_tasks_session");
      });

      it("starts one if any agent the message wakes has none", async () => {
        expect(
          await startsAnyTask([next, { ...next, agentName: "otheragent" }])
        ).toBe(true);
      });
    });

    it("is none once the message is stopped, and a stop returns those it had", async () => {
      const message = { channelId: "C1", messageId: "9.1" };
      const receivedAt = Date.now() - 1000;
      await createAgentTask(
        input("had", { ...thread, ...message }),
        receivedAt
      );

      const tasks = await stopMessage(message, "stop-message");

      expect(tasks.map(({ token }) => token)).toEqual(["had"]);
      expect(await getAgentTaskByToken("had")).toMatchObject({
        status: "canceled",
        expiresAt: null
      });
      const late = input("late-sibling", { ...message, threadKey: "9.9" });
      expect(await createAgentTask(late, receivedAt)).toBeNull();
      expect(await findOrCreateAgentTask(late, receivedAt)).toBeNull();
      expect(await getAgentTaskByToken("late-sibling")).toBeNull();
      // An edit of it, say, that came after the stop.
      expect(await createAgentTask(late, Date.now() + 1000)).not.toBeNull();
      expect(await stopMessage(message, "stop-message")).toEqual(tasks);
      expect((await getAgentTaskByToken("late-sibling"))?.status).toBe(
        "pending"
      );
    });
  });

  describe("terminal states", () => {
    it("markAgentTaskCanceled terminalizes a pending row, once", async () => {
      await createAgentTask(input("cx-a"));
      expect(await markAgentTaskCanceled("cx-a")).not.toBeNull();
      const row = await getAgentTaskByToken("cx-a");
      expect(row?.status).toBe("canceled");
      expect(row?.completedAt).toBeTruthy();
      // Idempotent: a replayed cancel flips nothing and reports it.
      expect(await markAgentTaskCanceled("cx-a")).toBeNull();
    });

    it("cancels a task parked on a human prompt", async () => {
      // A 🛑 must still reach a task waiting on an answer, so `awaiting-input` is
      // not terminal and stays cancelable.
      await createAgentTask(input("cx-park"));
      await suspendForInput("cx-park");
      expect(await markAgentTaskCanceled("cx-park")).not.toBeNull();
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
      expect(await markAgentTaskCanceled("cx-c")).toBeNull();
      expect((await getAgentTaskByToken("cx-c"))?.status).toBe("completed");
    });

    it("excludes every terminal status from the pending lookups", async () => {
      await createAgentTask(input("cx-done", { eventId: "EvTerm" }));
      await createAgentTask(input("cx-stop", { eventId: "EvTerm" }));
      await createAgentTask(input("cx-live", { eventId: "EvTerm" }));
      await completeAgentTask("cx-done");
      await markAgentTaskCanceled("cx-stop");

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
