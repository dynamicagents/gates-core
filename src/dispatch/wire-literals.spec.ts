import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "../../test/helpers/legacy-gate.js";
import {
  AgentCard,
  Message,
  SendMessageResponse,
  TaskState
} from "@a2a-js/sdk";
import {
  buildDispatchId,
  dispatchToAgent,
  resumeAgentTask,
  timeoutAgentTask
} from "../../test/helpers/legacy-gate.js";
import { buildAgentCard } from "../a2a/card.js";
import { contextIdFor } from "./index.js";
import { registerAgent } from "../storage/agents.js";
import { createAgentTask, suspendForInput } from "../storage/agent-tasks.js";
import {
  createHitlForm,
  getHitlForm,
  type HitlFormRow
} from "../storage/hitl-forms.js";
import {
  setAllowedRemoteAgentDomains,
  setPublicUrl
} from "../../test/helpers/legacy-gate.js";
import { makeTask } from "../../test/helpers/a2a.js";
import { ANSWER_TURN, choiceForm } from "../../test/helpers/hitl.js";
import { useStorageReset } from "../../test/helpers/storage.js";

/**
 * The values the gate puts on the wire, written out as literals.
 *
 * A remote agent keys its dedupe on the `messageId`, its conversation memory on
 * the `contextId`, and echoes the push `token` back to correlate a callback with
 * its `agent_tasks` row. Every one of them is state on the other side of the
 * wire, so a change re-keys every remote silently. The other specs check these
 * by shape or by recomputing them through the same function, which passes for
 * any derivation; only a typed-out literal fails when the derivation moves.
 *
 * Never edit an expected value here to make a refactor pass. A changed literal
 * is a wire break and needs a deliberate migration on the remote side.
 */

useStorageReset();

const ORIGIN = "https://gate.test";
const ENDPOINT = "https://remote.example.com/a2a";
const AGENT = {
  name: "alpha",
  kind: "remote" as const,
  a2aEndpoint: ENDPOINT,
  tenantId: "main"
};

interface Sent {
  message: Message;
  pushUrl: string | undefined;
  pushToken: string | undefined;
}

/** Capture every A2A POST and answer it with the accept-first Task ack. */
function stubRemote(sent: Sent[]): void {
  const card = buildAgentCard({
    name: "Remote",
    description: "wire literal test agent",
    url: ENDPOINT
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      if (request.method.toUpperCase() !== "POST") {
        return Response.json(AgentCard.toJSON(card));
      }
      const rpc = (await request.json()) as {
        id?: unknown;
        params?: {
          message?: unknown;
          configuration?: {
            taskPushNotificationConfig?: { url?: string; token?: string };
          };
        };
      };
      const push = rpc.params?.configuration?.taskPushNotificationConfig;
      sent.push({
        message: Message.fromJSON(rpc.params?.message ?? {}),
        pushUrl: push?.url,
        pushToken: push?.token
      });
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id ?? 1,
        result: SendMessageResponse.toJSON({
          payload: {
            $case: "task",
            value: makeTask({
              id: "task-wire",
              contextId: "reply",
              state: TaskState.TASK_STATE_SUBMITTED
            })
          }
        })
      });
    })
  );
}

beforeEach(async () => {
  await setPublicUrl(ORIGIN);
  await setAllowedRemoteAgentDomains(["example.com"]);
  // Resume and timeout wake the parked row through the event's
  // ReactionWorkflow; the signal itself is not part of the wire.
  vi.spyOn(env.REACTION_WORKFLOW, "get").mockResolvedValue({
    sendEvent: async () => {}
  } as unknown as WorkflowInstance);
});

describe("wire literals", () => {
  it("derives the dispatch id from the event id and the agent instance key", async () => {
    expect(
      await buildDispatchId("Ev-fixed", { kind: "remote", name: "alpha" })
    ).toBe("4ahmxfmv1nq3uxd45cz");
  });

  // The `contextId` a new task gets under each scope. The thread scope's is the
  // one the gate always sent before scopes existed, pinned through a dispatch
  // below; `channel` is the default an agent is registered with.
  it("gives each context scope its literal contextId", async () => {
    const ref = { channelId: "C0FIXED", threadKey: "1700000000.000100" };
    expect(await contextIdFor(AGENT, "agent", ref)).toBe(
      "agent=remote%3Aalpha"
    );
    expect(await contextIdFor(AGENT, "channel", ref)).toBe(
      "agent=remote%3Aalpha&channel=C0FIXED"
    );
    expect(await contextIdFor(AGENT, "thread", ref)).toBe(
      "agent=remote%3Aalpha&channel=C0FIXED&thread=1700000000.000100"
    );
  });

  it("sends a dispatch with the literal messageId, contextId and push token", async () => {
    const sent: Sent[] = [];
    stubRemote(sent);

    await dispatchToAgent(AGENT, {
      eventId: "Ev-fixed",
      text: "hello",
      channelId: "C0FIXED",
      channelName: "general",
      threadTs: "1700000000.000100",
      messageTs: "1700000000.000200",
      user: {
        slackUserId: "U0FIXED",
        displayName: null,
        isPrimaryOwner: false,
        isOrgAdmin: false
      },
      metadata: { agentKind: "remote", tenant: "main" }
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].message.messageId).toBe("4ahmxfmv1nq3uxd45cz");
    expect(sent[0].message.contextId).toBe(
      "agent=remote%3Aalpha&channel=C0FIXED&thread=1700000000.000100"
    );
    expect(sent[0].pushToken).toBe("4ahmxfmv1nq3uxd45cz");
    expect(sent[0].pushUrl).toBe("https://gate.test/a2a/notifications");
  });

  describe("continuations of a parked task", () => {
    const TOKEN = "tok-fixed";
    const REQUEST_ID = "req-fixed";

    async function parkedForm(): Promise<HitlFormRow> {
      await registerAgent({ ...AGENT, notifyOn: "mention" });
      await createAgentTask({
        token: TOKEN,
        taskId: "task-fixed",
        agentName: "alpha",
        channelId: "C0FIXED",
        messageId: "1700000000.000100",
        replyThreadId: "1700000000.000100",
        threadKey: "1700000000.000100",
        eventId: "Ev-fixed",
        startedBy: "U0FIXED",
        contextId:
          "agent=remote%3Aalpha&channel=C0FIXED&thread=1700000000.000100"
      });
      await suspendForInput(TOKEN);
      await createHitlForm({
        requestId: REQUEST_ID,
        token: TOKEN,
        taskId: "task-fixed",
        contextId:
          "agent=remote%3Aalpha&channel=C0FIXED&thread=1700000000.000100",
        agentName: "alpha",
        channelId: "C0FIXED",
        replyThreadId: "1700000000.000100",
        request: choiceForm(REQUEST_ID),
        deadlineAt: Math.floor(Date.now() / 1000) + 3600
      });
      const row = await getHitlForm(REQUEST_ID);
      if (!row) throw new Error("failed to seed the HITL form row");
      return row;
    }

    it("resumes with the literal answer messageId", async () => {
      const sent: Sent[] = [];
      stubRemote(sent);
      const row = await parkedForm();

      expect(
        await resumeAgentTask(row, {
          answers: { q1: { optionIds: ["approve"] } },
          answeredBy: "U0FIXED",
          turn: ANSWER_TURN
        })
      ).toBe("resumed");

      expect(sent).toHaveLength(1);
      expect(sent[0].message.messageId).toBe("tok-fixed:r:req-fixed");
    });

    it("times out with the literal timeout messageId", async () => {
      const sent: Sent[] = [];
      stubRemote(sent);
      const row = await parkedForm();

      await timeoutAgentTask(row);

      expect(sent).toHaveLength(1);
      expect(sent[0].message.messageId).toBe("tok-fixed:t:req-fixed");
    });
  });
});
