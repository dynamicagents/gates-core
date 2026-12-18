import { describe, it, expect, beforeEach } from "vitest";
import { testEnv as env } from "../helpers/env.js";
import { registerAgent } from "../../src/storage/agents.js";
import {
  createAgentTask,
  suspendForInput,
  resumeFromInput,
  getAgentTaskByToken,
  getPendingAgentTasksByMessage,
  completeAgentTask
} from "../../src/storage/agent-tasks.js";
import {
  createHitlForm,
  getHitlForm,
  claimHitlPromptDelivery,
  releaseHitlPromptDelivery,
  setHitlFormPromptMessageId,
  claimHitlAnswer,
  reopenHitlForm,
  cancelHitlForm,
  cancelHitlFormsByToken,
  expireStaleHitlForms,
  sweepStaleHitlForms,
  saveHitlDraft,
  hitlDraftOf,
  type CreateHitlFormInput
} from "../../src/storage/hitl-forms.js";
import { choiceForm } from "../helpers/hitl.js";
import { installTestChannel } from "../../src/testing/index.js";
import { useStorageReset } from "../helpers/storage.js";

useStorageReset();

// The models read the installed gate: `sanitizeName` on every display-name
// write, and the default task deadline and retention from its options.
beforeEach(() => {
  installTestChannel();
});

beforeEach(async () => {
  await registerAgent({
    name: "remoteagent",
    kind: "remote",
    a2aEndpoint: "https://agent.example.com/a2a",
    tenantId: "main",
    notifyOn: "mention"
  });
});

function input(
  requestId: string,
  over: Partial<CreateHitlFormInput> = {}
): CreateHitlFormInput {
  return {
    requestId,
    token: "tok-1",
    taskId: "task-1",
    contextId: "C1:1700.1",
    agentName: "remoteagent",
    channelId: "C1",
    replyThreadId: "1700.1",
    request: choiceForm(requestId, "Pick one", [
      { id: "a", label: "Alpha" },
      { id: "b", label: "Beta" }
    ]),
    deadlineAt: Math.floor(Date.now() / 1000) + 600,
    ...over
  };
}

describe("hitl-forms model", () => {
  it("creates and reads a request", async () => {
    expect(await createHitlForm(input("req-a"))).toBe(true);
    const row = await getHitlForm("req-a");
    expect(row?.status).toBe("awaiting");
    expect(row?.requestJson.questions[0]?.prompt).toBe("Pick one");
    expect(row?.contextId).toBe("C1:1700.1");
  });

  it("is idempotent on the requestId PK (dedup returns false, no clobber)", async () => {
    expect(
      await createHitlForm(
        input("req-b", { request: choiceForm("req-b", "first") })
      )
    ).toBe(true);
    expect(
      await createHitlForm(
        input("req-b", { request: choiceForm("req-b", "second") })
      )
    ).toBe(false);
    expect((await getHitlForm("req-b"))?.requestJson.questions[0]?.prompt).toBe(
      "first"
    );
  });

  it("records the Slack message ts", async () => {
    await createHitlForm(input("req-ts"));
    await setHitlFormPromptMessageId("req-ts", "1700.55");
    expect((await getHitlForm("req-ts"))?.promptMessageId).toBe("1700.55");
  });

  describe("claimHitlAnswer (first-click-wins)", () => {
    it("claims an awaiting request and returns the full row", async () => {
      await createHitlForm(input("req-c"));
      const claimed = await claimHitlAnswer("req-c", {
        answeredBy: "U1",
        answers: { q1: { optionIds: ["a"] } }
      });
      expect(claimed).not.toBeNull();
      expect(claimed?.status).toBe("answered");
      expect(claimed?.answeredBy).toBe("U1");
      expect(claimed?.answersJson).toEqual({ q1: { optionIds: ["a"] } });
      expect(claimed?.answeredAt).not.toBeNull();
    });

    it("lets exactly one of two racing claims win", async () => {
      await createHitlForm(input("req-race"));
      const [first, second] = await Promise.all([
        claimHitlAnswer("req-race", {
          answeredBy: "U1",
          answers: { q1: { optionIds: ["a"] } }
        }),
        claimHitlAnswer("req-race", {
          answeredBy: "U2",
          answers: { q1: { optionIds: ["b"] } }
        })
      ]);
      const winners = [first, second].filter((r) => r !== null);
      expect(winners).toHaveLength(1);
    });

    it("returns null for an already-answered, expired, or unknown request", async () => {
      await createHitlForm(input("req-d"));
      await claimHitlAnswer("req-d", {
        answeredBy: "U1",
        answers: { q1: { optionIds: ["a"] } }
      });
      expect(
        await claimHitlAnswer("req-d", {
          answeredBy: "U2",
          answers: { q1: { optionIds: ["b"] } }
        })
      ).toBeNull();
      expect(
        await claimHitlAnswer("req-nope", { answeredBy: "U2", answers: {} })
      ).toBeNull();
    });

    it("records a typed answer in place of a pick", async () => {
      await createHitlForm(input("req-free"));
      const claimed = await claimHitlAnswer("req-free", {
        answeredBy: "U1",
        answers: { q1: { text: "something else" } }
      });
      expect(claimed?.answersJson).toEqual({ q1: { text: "something else" } });
    });
  });

  describe("reopenHitlForm", () => {
    /** A task parked on its prompt, as `deliverHitlRequest` leaves it. */
    async function parkedTask(token: string) {
      await createAgentTask({
        token,
        taskId: "task-1",
        agentName: "remoteagent",
        channelId: "C1",
        messageId: "1700.1",
        replyThreadId: "1700.1",
        threadKey: "1700.1",
        eventId: `Ev-${token}`,
        startedBy: "U1",
        contextId: "ctx-1"
      });
      await suspendForInput(token);
    }

    it("reopens an answered request while its task is parked, clearing the answer", async () => {
      await parkedTask("tok-open");
      await createHitlForm(input("req-open", { token: "tok-open" }));
      await claimHitlAnswer("req-open", {
        answeredBy: "U1",
        answers: { q1: { text: "typed" } }
      });

      expect(await reopenHitlForm("req-open")).toBe(true);
      const row = await getHitlForm("req-open");
      expect(row?.status).toBe("awaiting");
      expect(row?.answeredBy).toBeNull();
      expect(row?.answersJson).toBeNull();
      expect(row?.answeredAt).toBeNull();

      // Open again means claimable again.
      expect(
        await claimHitlAnswer("req-open", {
          answeredBy: "U2",
          answers: { q1: { optionIds: ["b"] } }
        })
      ).not.toBeNull();
    });

    it("reopens one asked while its task works, which is still open", async () => {
      // A task asks as it works, so the row is pending, not parked, when the
      // answer that never reached the agent comes back.
      await createAgentTask({
        token: "tok-work",
        taskId: "task-1",
        agentName: "remoteagent",
        channelId: "C1",
        messageId: "1700.1",
        replyThreadId: "1700.1",
        threadKey: "1700.1",
        eventId: "Ev-work",
        startedBy: "U1",
        contextId: "ctx-1"
      });
      await createHitlForm(input("req-work", { token: "tok-work" }));
      await claimHitlAnswer("req-work", {
        answeredBy: "U1",
        answers: { q1: { optionIds: ["a"] } }
      });

      expect(await reopenHitlForm("req-work")).toBe(true);
      expect((await getHitlForm("req-work"))?.status).toBe("awaiting");
    });

    it("leaves the answer when the task has ended", async () => {
      await parkedTask("tok-done");
      await createHitlForm(input("req-over", { token: "tok-done" }));
      await claimHitlAnswer("req-over", {
        answeredBy: "U1",
        answers: { q1: { optionIds: ["a"] } }
      });
      // The task finished while the answer was on its way.
      await completeAgentTask("tok-done");

      expect(await reopenHitlForm("req-over")).toBe(false);
      expect((await getHitlForm("req-over"))?.status).toBe("answered");
    });

    it("does not touch a request that was never answered", async () => {
      await parkedTask("tok-idle");
      await createHitlForm(input("req-idle", { token: "tok-idle" }));
      await createHitlForm(input("req-shut", { token: "tok-idle" }));
      await cancelHitlForm("req-shut");

      expect(await reopenHitlForm("req-idle")).toBe(false);
      expect(await reopenHitlForm("req-shut")).toBe(false);
      expect(await reopenHitlForm("req-nope")).toBe(false);
      expect((await getHitlForm("req-shut"))?.status).toBe("canceled");
    });

    it("does not reopen on the strength of another task being parked", async () => {
      await parkedTask("tok-other");
      await createHitlForm(input("req-orphan", { token: "tok-gone" }));
      await claimHitlAnswer("req-orphan", {
        answeredBy: "U1",
        answers: { q1: { optionIds: ["a"] } }
      });

      expect(await reopenHitlForm("req-orphan")).toBe(false);
    });
  });

  describe("cancelHitlRequest", () => {
    it("cancels one awaiting request, once, and leaves its siblings open", async () => {
      await createHitlForm(input("req-one", { token: "tok-z" }));
      await createHitlForm(input("req-two", { token: "tok-z" }));
      expect(await cancelHitlForm("req-one")).toBe(true);
      expect(await cancelHitlForm("req-one")).toBe(false);
      expect((await getHitlForm("req-one"))?.status).toBe("canceled");
      expect((await getHitlForm("req-two"))?.status).toBe("awaiting");
    });

    it("does not reopen or overwrite an answered request", async () => {
      await createHitlForm(input("req-done"));
      await claimHitlAnswer("req-done", {
        answeredBy: "U1",
        answers: { q1: { optionIds: ["a"] } }
      });
      expect(await cancelHitlForm("req-done")).toBe(false);
      expect((await getHitlForm("req-done"))?.status).toBe("answered");
    });
  });

  describe("cancelHitlFormsByToken", () => {
    it("cancels every open request for a token and returns them", async () => {
      await createHitlForm(input("req-e", { token: "tok-x" }));
      await createHitlForm(input("req-f", { token: "tok-x" }));
      const canceled = await cancelHitlFormsByToken("tok-x");
      expect(canceled.map((r) => r.requestId).sort()).toEqual([
        "req-e",
        "req-f"
      ]);
      expect((await getHitlForm("req-e"))?.status).toBe("canceled");
    });

    it("does not touch already-answered requests", async () => {
      await createHitlForm(input("req-g", { token: "tok-y" }));
      await claimHitlAnswer("req-g", {
        answeredBy: "U1",
        answers: { q1: { optionIds: ["a"] } }
      });
      const canceled = await cancelHitlFormsByToken("tok-y");
      expect(canceled).toHaveLength(0);
      expect((await getHitlForm("req-g"))?.status).toBe("answered");
    });
  });

  describe("expireStaleHitlForms", () => {
    it("expires only awaiting requests past their deadline", async () => {
      const now = Math.floor(Date.now() / 1000);
      await createHitlForm(input("req-past", { deadlineAt: now - 10 }));
      await createHitlForm(input("req-future", { deadlineAt: now + 1000 }));
      const expired = await expireStaleHitlForms(now);
      expect(expired.map((r) => r.requestId)).toEqual(["req-past"]);
      expect((await getHitlForm("req-past"))?.status).toBe("expired");
      expect((await getHitlForm("req-future"))?.status).toBe("awaiting");
    });
  });

  it("keeps each person's way through a paged form apart, while it is open", async () => {
    await createHitlForm(input("req-d"));
    const one = { page: 1, answers: { q1: { optionIds: ["a"] as [string] } } };
    const two = { page: 0, answers: { q1: { text: "neither" } } };
    expect(await saveHitlDraft("req-d", "U1", one)).toBe(true);
    expect(await saveHitlDraft("req-d", "U2", two)).toBe(true);
    expect(await saveHitlDraft("req-d", "U1", { ...one, page: 2 })).toBe(true);

    const row = (await getHitlForm("req-d"))!;
    expect(hitlDraftOf(row, "U1")).toEqual({ ...one, page: 2 });
    expect(hitlDraftOf(row, "U2")).toEqual(two);
    expect(hitlDraftOf(row, "U3")).toBeUndefined();

    await claimHitlAnswer("req-d", {
      answeredBy: "U2",
      answers: { q1: { text: "neither" } }
    });
    expect(await saveHitlDraft("req-d", "U1", one)).toBe(false);
  });

  it("keeps a draft for any channel's user id, each apart from the others", async () => {
    // The contract puts no shape on a user id, so whatever a channel uses,
    // including what would end or step through a JSON path, keeps its own draft.
    const ids = [
      "U1",
      "@alice:server",
      "user-123",
      "a.b",
      'x"y',
      "a\\b",
      "$[0]",
      "%0040",
      "@"
    ];
    await createHitlForm(input("req-ids"));
    for (const [page, id] of ids.entries()) {
      expect(await saveHitlDraft("req-ids", id, { page, answers: {} })).toBe(
        true
      );
    }
    const row = (await getHitlForm("req-ids"))!;
    for (const [page, id] of ids.entries()) {
      expect(hitlDraftOf(row, id)).toEqual({ page, answers: {} });
    }
    // A Slack id is stored under itself, so drafts kept before this read back.
    expect(row.draftsJson).toHaveProperty("U1");
  });

  describe("the claim on asking the channel", () => {
    const LEASE = 60;

    /** Age the claim on `requestId`, as time passing would. */
    async function ageClaim(requestId: string, seconds: number) {
      await env.DB.prepare(
        "UPDATE hitl_forms SET prompt_claimed_at = unixepoch() - ? WHERE request_id = ?"
      )
        .bind(seconds, requestId)
        .run();
    }

    it("belongs to whoever created the form, until it lapses", async () => {
      await createHitlForm(input("req-claim"));
      expect(await claimHitlPromptDelivery("req-claim", LEASE)).toBe(false);

      await ageClaim("req-claim", LEASE);
      // Taken over once: the take-over is itself a fresh claim.
      expect(await claimHitlPromptDelivery("req-claim", LEASE)).toBe(true);
      expect(await claimHitlPromptDelivery("req-claim", LEASE)).toBe(false);
    });

    it("goes to one of two deliveries taking over at once", async () => {
      await createHitlForm(input("req-race"));
      await ageClaim("req-race", LEASE);
      const won = await Promise.all([
        claimHitlPromptDelivery("req-race", LEASE),
        claimHitlPromptDelivery("req-race", LEASE)
      ]);
      expect(won.filter(Boolean)).toHaveLength(1);
    });

    it("is free at once when the delivery holding it gives it up", async () => {
      await createHitlForm(input("req-release"));
      await releaseHitlPromptDelivery("req-release");
      expect(await claimHitlPromptDelivery("req-release", LEASE)).toBe(true);
    });

    it("is free on a row written before the claim was recorded", async () => {
      await createHitlForm(input("req-old"));
      await env.DB.prepare(
        "UPDATE hitl_forms SET prompt_claimed_at = NULL WHERE request_id = ?"
      )
        .bind("req-old")
        .run();
      expect(await claimHitlPromptDelivery("req-old", LEASE)).toBe(true);
    });

    it("cannot be taken once a prompt is recorded, or the form is closed", async () => {
      await createHitlForm(input("req-shown"));
      await setHitlFormPromptMessageId("req-shown", "");
      await ageClaim("req-shown", LEASE);
      expect(await claimHitlPromptDelivery("req-shown", LEASE)).toBe(false);

      await createHitlForm(input("req-gone"));
      await cancelHitlForm("req-gone");
      await ageClaim("req-gone", LEASE);
      expect(await claimHitlPromptDelivery("req-gone", LEASE)).toBe(false);
    });
  });

  it("sweeps only resolved rows older than the cutoff", async () => {
    await createHitlForm(input("req-sweep"));
    expect(await sweepStaleHitlForms(24 * 60 * 60)).toBe(0);
    // A negative window (cutoff in the future) collects everything.
    expect(await sweepStaleHitlForms(-10)).toBeGreaterThanOrEqual(1);
    expect(await getHitlForm("req-sweep")).toBeNull();
  });
});

describe("agent_tasks suspend/resume for input", () => {
  function taskInput(token: string) {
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
      contextId: "ctx-1"
    };
  }

  it("parks a pending task and resumes it", async () => {
    await createAgentTask(taskInput("tok-s"));
    expect(await suspendForInput("tok-s")).toBe(true);
    expect((await getAgentTaskByToken("tok-s"))?.status).toBe("awaiting-input");
    // Idempotent: a second suspend is a no-op.
    expect(await suspendForInput("tok-s")).toBe(false);

    // Returns the event id so the caller can wake the ReactionWorkflow: a resume
    // starts a fresh processing leg, and the workflow times legs itself.
    expect(await resumeFromInput("tok-s")).toBe("Ev1");
    expect((await getAgentTaskByToken("tok-s"))?.status).toBe("pending");
    // Idempotent: nothing left parked, so nothing to signal.
    expect(await resumeFromInput("tok-s")).toBeNull();
  });

  it("keeps a parked task cancelable via the fan-out lookup", async () => {
    await createAgentTask(taskInput("tok-park"));
    await suspendForInput("tok-park");
    const rows = await getPendingAgentTasksByMessage("C1", "1700.1");
    expect(rows.map((r) => r.token)).toContain("tok-park");
  });

  it("completes a parked task (a 🛑 on a task awaiting input)", async () => {
    await createAgentTask(taskInput("tok-cancel"));
    await suspendForInput("tok-cancel");
    expect(await completeAgentTask("tok-cancel")).toBe(true);
    expect((await getAgentTaskByToken("tok-cancel"))?.status).toBe("completed");
  });
});
