import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { HitlAnswer } from "@dynamicagents/g2a-protocol";
import {
  answerHumanPrompt,
  closeIfEnded,
  closeOpenHitlPrompts
} from "../../src/hitl/lifecycle.js";
import {
  createAgentTask,
  suspendForInput
} from "../../src/storage/agent-tasks.js";
import { registerAgent } from "../../src/storage/agents.js";
import {
  recordVerifiedOrigin,
  setAllowedRemoteAgentDomains
} from "../../src/storage/configs.js";
import {
  createHitlForm,
  getHitlForm,
  setHitlFormPromptMessageId
} from "../../src/storage/hitl-forms.js";
import {
  installTestChannel,
  type TestChannel
} from "../../src/testing/index.js";
import { answerTurn, choiceForm } from "../helpers/hitl.js";
import { useStorageReset } from "../helpers/storage.js";

useStorageReset();

const ANSWERS: Record<string, HitlAnswer> = {
  q1: { optionIds: ["approve"] }
};

let channel: TestChannel;

beforeEach(async () => {
  channel = installTestChannel();
  await recordVerifiedOrigin("https://gate.test");
  await setAllowedRemoteAgentDomains(["example.com"]);
  await registerAgent({
    name: "alpha",
    kind: "remote",
    a2aEndpoint: "https://remote.example.com/a2a",
    tenantId: "main",
    notifyOn: "mention"
  });
  await createAgentTask({
    token: "tok-1",
    taskId: "task-1",
    agentName: "alpha",
    channelId: "C1",
    messageId: "1.1",
    replyThreadId: "1.1",
    threadKey: "1.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "ctx-1"
  });
  await suspendForInput("tok-1");
  await createHitlForm({
    requestId: "req-1",
    token: "tok-1",
    taskId: "task-1",
    contextId: "ctx",
    agentName: "alpha",
    channelId: "C1",
    replyThreadId: "1.1",
    request: choiceForm("req-1"),
    deadlineAt: Math.floor(Date.now() / 1000) + 3600
  });
  await setHitlFormPromptMessageId("req-1", "prompt-1");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function updates(): unknown[] {
  return channel.calls
    .filter((c) => c.method === "updateHumanPrompt")
    .map((c) => c.args[1]);
}

describe("answerHumanPrompt", () => {
  it("re-opens the prompt when the answer never reaches the agent", async () => {
    // Every attempt fails without a verdict; the retry pauses are skipped.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unavailable", { status: 503 }))
    );
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const order: string[] = [];

    const outcome = await answerHumanPrompt(
      "req-1",
      { answeredBy: "U2", answers: ANSWERS, turn: answerTurn("U2") },
      async () => {
        order.push("sending");
      }
    );

    expect(outcome.kind).toBe("reopened");
    expect(order).toEqual(["sending"]);
    expect((await getHitlForm("req-1"))?.status).toBe("awaiting");
    // Not marked answered: the channel asks again instead.
    expect(updates()).toEqual([]);
  });

  it("refuses an answer whose turn names someone else, before claiming it", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      answerHumanPrompt("req-1", {
        answeredBy: "U2",
        answers: ANSWERS,
        turn: answerTurn("UBOSS")
      })
    ).rejects.toThrow(/turn naming UBOSS/);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await getHitlForm("req-1"))?.status).toBe("awaiting");
  });

  it("reports a prompt that is no longer open without sending anything", async () => {
    await closeOpenHitlPrompts("tok-1", "canceled");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const outcome = await answerHumanPrompt("req-1", {
      answeredBy: "U2",
      answers: ANSWERS,
      turn: answerTurn("U2")
    });

    expect(outcome.kind).toBe("not-open");
    expect(outcome.kind === "not-open" && outcome.form?.status).toBe(
      "canceled"
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("closing prompts", () => {
  it("closes every open prompt of a task, saying why", async () => {
    await closeOpenHitlPrompts("tok-1", "canceled");
    await closeOpenHitlPrompts("tok-1", "canceled"); // idempotent

    expect((await getHitlForm("req-1"))?.status).toBe("canceled");
    expect(updates()).toEqual(["canceled"]);
  });

  it("closes a restored prompt whose task ended meanwhile", async () => {
    await closeIfEnded("req-1");
    expect(updates()).toEqual([]);

    await closeOpenHitlPrompts("tok-1", "canceled");
    await closeIfEnded("req-1");
    expect(updates()).toEqual(["canceled", "closed"]);
  });

  it("logs, rather than throws, a prompt update the channel fails", async () => {
    channel.failing.add("updateHumanPrompt");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await closeOpenHitlPrompts("tok-1", "closed");

    expect((await getHitlForm("req-1"))?.status).toBe("canceled");
    expect(error).toHaveBeenCalled();
  });
});
