import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { type Message, type TaskPushNotificationConfig } from "@a2a-js/sdk";
import {
  sendA2ARemote,
  cancelA2ARemote,
  sanitizeAgentReply
} from "./client.js";
import {
  agentEndpoint,
  type AgentRequest,
  cancels,
  refuses,
  repliesInline,
  userMessage as buildUserMessage
} from "../testing/index.js";
import { installTestAdapter } from "../../test/helpers/adapter.js";

// The A2A client that sends to an agent and cancels its tasks.

const ENDPOINT = "https://remote.example.com/a2a";
/** Which agent at that endpoint — one endpoint may serve several. */
const TENANT = "main";

/** The push config the gate hands a remote agent (v1.0 flattened shape). */
const PUSH: TaskPushNotificationConfig = {
  tenant: "",
  id: "",
  taskId: "",
  url: "https://gw.example.com/a2a/notifications",
  token: "ntok-9",
  authentication: undefined
};

function userMessage(text: string): Message {
  return buildUserMessage(text, { contextId: "C1:T1" });
}

/** Stub the network with a remote answering `answer`, by default an accept. */
function stubRemote(
  answer?: Parameters<typeof agentEndpoint>[1]
): AgentRequest[] {
  const requests: AgentRequest[] = [];
  vi.stubGlobal("fetch", agentEndpoint(requests, answer));
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sendA2ARemote — async remote accept", () => {
  it("injects the gate JWT as a Bearer header and sends the push config", async () => {
    const requests = stubRemote();

    const result = await sendA2ARemote(
      { endpoint: ENDPOINT, authToken: "tok-123", tenant: TENANT },
      userMessage("hi"),
      PUSH
    );

    expect(result).toEqual({ kind: "accepted", taskId: "task-1" });

    expect(requests).toHaveLength(1);
    expect(requests[0].authorization).toBe("Bearer tok-123");
    // The push-notification config must ride on the SendMessage params. v1.0
    // renamed the field and flattened the config into it.
    expect(requests[0].push).toMatchObject({
      url: "https://gw.example.com/a2a/notifications",
      token: "ntok-9"
    });
  });

  it("returns contract_violation when required Task acceptance/id is missing", async () => {
    stubRemote(() => repliesInline());

    const result = await sendA2ARemote(
      { endpoint: ENDPOINT, authToken: "t", tenant: TENANT },
      userMessage("hi"),
      { ...PUSH, token: "n" }
    );
    expect(result).toEqual({ kind: "contract_violation" });
  });
});

describe("sendA2ARemote — A2A protocol refusals", () => {
  it.each([
    [-32009, "version not supported"],
    [-32602, "malformed request"],
    [-32004, "unsupported operation"],
    [-32003, "push notifications unsupported"]
  ])(
    "folds %i into a protocol_error instead of throwing (%s)",
    async (code) => {
      stubRemote(() => refuses(code));
      const out = await sendA2ARemote(
        { endpoint: ENDPOINT, authToken: "t", tenant: TENANT },
        userMessage("hi"),
        PUSH
      );
      expect(out).toEqual({ kind: "protocol_error", code });
    }
  );

  it("rethrows -32603 so the workflow still retries an agent-side fault", async () => {
    // The carve-out that keeps a recoverable blip from becoming a hard failure.
    stubRemote(() => refuses(-32603, "boom"));
    await expect(
      sendA2ARemote(
        { endpoint: ENDPOINT, authToken: "t", tenant: TENANT },
        userMessage("hi"),
        PUSH
      )
    ).rejects.toThrow(/boom/);
  });

  it("rethrows a transport failure with its original message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      })
    );
    await expect(
      sendA2ARemote(
        { endpoint: ENDPOINT, authToken: "t", tenant: TENANT },
        userMessage("hi"),
        PUSH
      )
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("a redirect from the agent's endpoint", () => {
  // Followed, a 307 would re-send the message to a host no approved-domain
  // check ever saw. The mode is asserted too: `fetch` follows by default, and a
  // stub cannot show it doing so.
  it.each([302, 307])("is refused, not followed (%i)", async (status) => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, {
          status,
          headers: { location: "https://elsewhere.example.net/a2a" }
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const target = { endpoint: ENDPOINT, authToken: "t", tenant: TENANT };

    await expect(
      sendA2ARemote(target, userMessage("hi"), PUSH)
    ).rejects.toThrow(`redirect (HTTP ${status})`);
    expect(await cancelA2ARemote(target, "task-9")).toBe(false);

    expect(fetchMock.mock.calls.map(([, init]) => init?.redirect)).toEqual([
      "manual",
      "manual"
    ]);
  });
});

describe("sendA2ARemote — accept timeout", () => {
  it("aborts an accept that outlives the target's acceptTimeoutMs", async () => {
    // An agent that never answers: the request settles only when it is aborted.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new Error("accept aborted"))
            );
          })
      )
    );
    await expect(
      sendA2ARemote(
        {
          endpoint: ENDPOINT,
          authToken: "t",
          tenant: TENANT,
          acceptTimeoutMs: 10
        },
        userMessage("hi"),
        PUSH
      )
    ).rejects.toThrow(/accept aborted/);
  });

  it("aborts a response whose body never ends", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
            init?.signal?.addEventListener("abort", () =>
              controller.error(new Error("body aborted"))
            );
          }
        });
        return new Response(body, {
          headers: { "content-type": "application/json" }
        });
      })
    );
    await expect(
      sendA2ARemote(
        {
          endpoint: ENDPOINT,
          authToken: "t",
          tenant: TENANT,
          acceptTimeoutMs: 50
        },
        userMessage("hi"),
        PUSH
      )
    ).rejects.toThrow();
  }, 2_000);
});

describe("cancelA2ARemote: A2A tasks/cancel", () => {
  const cancel = () =>
    cancelA2ARemote(
      { endpoint: ENDPOINT, authToken: "t", tenant: TENANT },
      "task-9"
    );

  it("has stopped a task the agent answers with", async () => {
    stubRemote(() => cancels("task-9"));
    expect(await cancel()).toBe(true);
  });

  it.each([
    [-32002, "already over", true],
    [-32001, "not a task it has", true],
    [-32004, "does not implement cancellation", false],
    [-32603, "failed inside the agent", false]
  ])("reads %i (%s) as stopped: %s", async (code, _why, stopped) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    stubRemote(() => refuses(code, "boom"));
    expect(await cancel()).toBe(stopped);
    // A stop that did not take is the one worth finding in the logs.
    expect(logged).toHaveBeenCalledTimes(stopped ? 0 : 1);
  });

  it("has not stopped a task whose agent cannot be reached", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      })
    );
    expect(await cancel()).toBe(false);
  });
});

describe("sanitizeAgentReply — untrusted reply hardening", () => {
  // The defanging is the installed adapter's; the cap is core's.
  beforeEach(() => {
    installTestAdapter();
  });

  it("strips control characters and caps an oversized reply", () => {
    const hostile = "x".repeat(20_000) + "\u0007bell";
    const reply = sanitizeAgentReply(hostile);
    expect(reply).not.toContain("\u0007");
    // 16_000 chars + the truncation ellipsis.
    expect(reply.length).toBe(16_001);
    expect(reply.endsWith("…")).toBe(true);
  });

  it("keeps tabs and newlines", () => {
    expect(sanitizeAgentReply("a\tb\nc")).toBe("a\tb\nc");
  });

  it("neutralizes channel-wide mentions so a hostile reply can't notify everyone", () => {
    const reply = sanitizeAgentReply(
      "urgent <!channel> and <!here> and <!subteam^S1|@grp> now"
    );
    expect(reply).toBe("urgent channel and here and subteam^S1|@grp now");

    // The plain spelling too — Slack links these up when link_names is set.
    expect(sanitizeAgentReply("ping @channel and @everyone")).toBe(
      "ping channel and everyone"
    );
  });
});
