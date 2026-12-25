import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  MAX_MESSAGE_TEXT_BYTES,
  type HitlAnswer
} from "@dynamicagents/g2a-protocol";
import { partsText } from "../a2a/parts.js";
import { renderTurn } from "../dispatch/turn.js";
import {
  answerHumanPrompt,
  answersFit,
  getHumanPrompt,
  closeOpenHitlPrompts
} from "./lifecycle.js";
import { createAgentTask, suspendForInput } from "../storage/agent-tasks.js";
import { registerAgent } from "../storage/agents.js";
import { setAllowedRemoteAgentDomains } from "../storage/configs.js";
import {
  createHitlForm,
  getHitlForm,
  saveHitlDraft,
  saveHitlFormPlatformRef,
  setHitlFormPromptMessageId
} from "../storage/hitl-forms.js";
import {
  accepts,
  agentEndpoint,
  choiceForm,
  useStorageReset
} from "../testing/index.js";
import {
  installTestAdapter,
  type TestAdapter
} from "../../test/helpers/adapter.js";
import { saveChannelNames } from "../storage/channels.js";

useStorageReset();

const ANSWERS: Record<string, HitlAnswer> = {
  q1: { optionIds: ["approve"] }
};

const AUTHOR = { id: "U2", displayName: "Bea" };

let adapter: TestAdapter;

beforeEach(async () => {
  adapter = installTestAdapter();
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

/** An agent that takes any answer: the words of each one it is sent. */
function captureAnswers(): string[] {
  const texts: string[] = [];
  vi.stubGlobal(
    "fetch",
    agentEndpoint([], ({ message }) => {
      texts.push(partsText(message.parts));
      return accepts();
    })
  );
  return texts;
}

function updates(): unknown[] {
  return adapter.calls
    .filter((c) => c.method === "updateHumanPrompt")
    .map((c) => c.args[1]);
}

describe("getHumanPrompt", () => {
  it("returns the same prompt by either reference and only the caller's draft", async () => {
    const draft = { page: 1, layoutVersion: 2, answers: ANSWERS };
    await saveHitlFormPlatformRef("req-1", "platform-ref");
    await saveHitlDraft("req-1", AUTHOR.id, draft);
    await saveHitlDraft("req-1", "U3", { page: 0, answers: {} });
    const expected = {
      requestId: "req-1",
      request: choiceForm("req-1"),
      status: "awaiting",
      answeredBy: null,
      agentName: "alpha",
      ref: { channelId: "C1", replyThreadId: "1.1" }
    };

    expect(await getHumanPrompt({ requestId: "req-1" }, AUTHOR.id)).toEqual({
      ...expected,
      draft
    });
    expect(await getHumanPrompt({ platformRef: "platform-ref" }, "U4")).toEqual(
      expected
    );
  });
});

describe("answerHumanPrompt", () => {
  it("re-opens the prompt when the answer never reaches the agent", async () => {
    // Every attempt fails without a verdict; the retry pauses are skipped.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unavailable", { status: 503 }))
    );
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const outcome = await answerHumanPrompt("req-1", {
      author: AUTHOR,
      answers: ANSWERS
    });

    expect(outcome.kind).toBe("reopened");
    expect((await getHitlForm("req-1"))?.status).toBe("awaiting");
    // Not marked answered: the adapter asks again instead.
    expect(updates()).toEqual([]);
  });

  it("sends it in a turn naming whoever answered, where, and when", async () => {
    await saveChannelNames([{ channelId: "C1", name: "general" }]);
    const texts = captureAnswers();

    const outcome = await answerHumanPrompt("req-1", {
      author: AUTHOR,
      answers: ANSWERS
    });

    expect(outcome.kind).toBe("answered");
    expect(texts).toEqual([
      expect.stringMatching(
        /^<turn from="Bea" id="U2" channel="general" at="[\d-]+T[\d:.]+Z">Approve<\/turn>$/
      )
    ]);
    expect(await getHitlForm("req-1")).toMatchObject({
      status: "answered",
      answeredBy: "U2",
      answersJson: ANSWERS
    });
  });

  // The agent refuses either, and by then the question would be spent on it.
  it.each<[string, Record<string, HitlAnswer>]>([
    ["invalid", {}],
    ["too-long", { q1: { text: "a".repeat(MAX_MESSAGE_TEXT_BYTES) } }]
  ])("claims nothing for an %s answer", async (reason, answers) => {
    const texts = captureAnswers();

    expect(
      await answerHumanPrompt("req-1", { author: AUTHOR, answers })
    ).toMatchObject({ kind: "unsendable", reason });

    expect(texts).toEqual([]);
    expect((await getHitlForm("req-1"))?.status).toBe("awaiting");
  });

  it("reports a prompt that is no longer open without sending anything", async () => {
    await closeOpenHitlPrompts("tok-1", "canceled");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const outcome = await answerHumanPrompt("req-1", {
      author: AUTHOR,
      answers: ANSWERS
    });

    expect(outcome.kind).toBe("not-open");
    expect(outcome.kind === "not-open" && outcome.form?.status).toBe(
      "canceled"
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("answersFit", () => {
  const fits = async (text: string) =>
    answersFit((await getHumanPrompt({ requestId: "req-1" }, AUTHOR.id))!, {
      author: AUTHOR,
      answers: { q1: { text } }
    });

  /** What the `<turn>` around an answer by {@link AUTHOR} in C1 takes. */
  const WRAPPER_BYTES = new TextEncoder().encode(
    renderTurn("", {
      author: AUTHOR,
      channel: "C1",
      at: new Date(0).toISOString()
    })
  ).byteLength;
  const ROOM = MAX_MESSAGE_TEXT_BYTES - WRAPPER_BYTES;

  it("holds the text as sent, its `<turn>` included, to the agent's bound", async () => {
    expect(await fits("a".repeat(ROOM))).toBe(true);
    expect(await fits("a".repeat(ROOM + 1))).toBe(false);
  });

  it("counts bytes, not characters", async () => {
    expect(await fits("é".repeat(ROOM / 2 + 1))).toBe(false);
  });

  it("counts what the wrapper escapes", async () => {
    // `<turn` goes as `&lt;turn`, three bytes longer than it was typed.
    expect(await fits(`<turn ${"a".repeat(ROOM - 6)}`)).toBe(false);
    expect(await fits(`<turn ${"a".repeat(ROOM - 9)}`)).toBe(true);
  });

  it("counts the headings several answers are sent under", async () => {
    const form = (await getHumanPrompt({ requestId: "req-1" }, AUTHOR.id))!;
    const [question] = choiceForm("req-1").questions;
    const two = {
      ...form,
      request: {
        ...form.request,
        questions: [question, { ...question, id: "q2" }]
      }
    };
    const text = "a".repeat(ROOM / 2 - 1);
    const answers = { q1: { text }, q2: { text } };
    expect(await answersFit(two, { author: AUTHOR, answers })).toBe(false);
  });
});

describe("closing prompts", () => {
  it("closes every open prompt of a task, saying why", async () => {
    await closeOpenHitlPrompts("tok-1", "canceled");
    await closeOpenHitlPrompts("tok-1", "canceled"); // idempotent

    expect((await getHitlForm("req-1"))?.status).toBe("canceled");
    expect(updates()).toEqual(["canceled"]);
  });

  it("logs, rather than throws, a prompt update the adapter fails", async () => {
    adapter.failing.add("updateHumanPrompt");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await closeOpenHitlPrompts("tok-1", "closed");

    expect((await getHitlForm("req-1"))?.status).toBe("canceled");
    expect(error).toHaveBeenCalled();
  });
});
