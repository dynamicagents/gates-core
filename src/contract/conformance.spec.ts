import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  createExecutionContext,
  createScheduledController
} from "cloudflare:test";
import {
  Message,
  SendMessageResponse,
  Task,
  TaskState,
  type Part
} from "@a2a-js/sdk";
import { decodeJwt } from "jose";
import type { HitlAnswer } from "@dynamicagents/g2a-protocol";
import {
  JWKS_PATH,
  NOTIFICATION_TOKEN_HEADER
} from "@dynamicagents/g2a-protocol";
import { BUILTIN_AGENTS } from "../../test/helpers/builtins.js";
import { testEnv as env } from "../../test/helpers/env.js";
import { makeKey, signJwt, type TestKey } from "../../test/helpers/auth.js";
import {
  makeTask,
  notificationBody,
  taskEnvelope
} from "../../test/helpers/a2a.js";
import { answerTurn, choiceForm } from "../../test/helpers/hitl.js";
import { dataPart, textPart } from "../a2a/parts.js";
import type {
  AgentReply,
  HitlFormView,
  HitlPromptState,
  PostedHitlForm
} from "./index.js";
import {
  BuiltinUnavailableError,
  cancelTaskRow,
  contextIdFor,
  dispatchToAgent,
  type DispatchAgentRef,
  type DispatchPayload
} from "../dispatch/index.js";
import { answerHumanPrompt, expireHitlRequests } from "../hitl/index.js";
import { NOTIFICATIONS_PATH } from "../notifications/index.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  getHitlForm,
  recordVerifiedOrigin,
  registerAgent,
  setAdminChannelId,
  setAllowedRemoteAgentDomains
} from "../storage/index.js";
import {
  __resetGateForTests,
  TEST_GATE_OPTIONS,
  testChannel,
  type TestChannel,
  type TestChannelOptions,
  registrySql,
  useStorageReset
} from "../testing/index.js";
import { createGate, type Gate } from "../worker/index.js";

/**
 * Core end to end against the in-memory test channel: what the contract
 * promises a channel, and the trust decisions core keeps for itself whatever
 * the channel answers. Nothing here names a real channel; a case that needed
 * one would mean the contract is wrong.
 */

useStorageReset();

/**
 * The `contextId` a case hands `dispatchToAgent` where which one it is does not
 * matter: the channel decides it before the dispatch, with `contextIdFor`.
 */
const SENT_CONTEXT = "agent=test&channel=C1";

const ORIGIN = "https://gate.test";
const CALLBACK_URL = `${ORIGIN}${NOTIFICATIONS_PATH}`;
const ENDPOINT = "https://agent.example.com/a2a";
const AGENT_JKU = "https://agent.example.com/.well-known/jwks.json";
const AGENT_KID = "agent-key-1";
const BUILTIN_ENDPOINT = `${ORIGIN}/agents/a2a`;
const BUILTIN_JKU = `${ORIGIN}/agents/jwks.json`;
const ADMIN_CHANNEL = "C_ADMIN";

const ALPHA: DispatchAgentRef = {
  name: "alpha",
  kind: "remote",
  a2aEndpoint: ENDPOINT,
  tenantId: "main"
};
const ADMIN: DispatchAgentRef = {
  name: "admin",
  kind: "local",
  a2aEndpoint: "http://admin.local",
  tenantId: "admin"
};

/** One A2A request an agent received. */
interface Received {
  url: string;
  method: string | undefined;
  authorization: string | null;
  tenant: string | undefined;
  message: Message;
}

/**
 * An agent's A2A endpoint: records each JSON-RPC call and answers a send with
 * the accept-first Task ack and a cancel with the canceled Task.
 */
function agentEndpoint(received: Received[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const rpc = (await request.json()) as {
      id?: unknown;
      method?: string;
      params?: { message?: unknown; tenant?: string };
    };
    received.push({
      url: request.url,
      method: rpc.method,
      authorization: request.headers.get("authorization"),
      tenant: rpc.params?.tenant,
      message: Message.fromJSON(rpc.params?.message ?? {})
    });
    if (rpc.method === "CancelTask") {
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id ?? 1,
        result: Task.toJSON(
          makeTask({ id: "task-1", state: TaskState.TASK_STATE_CANCELED })
        )
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: rpc.id ?? 1,
      result: SendMessageResponse.toJSON({
        payload: {
          $case: "task",
          value: makeTask({
            id: "task-1",
            state: TaskState.TASK_STATE_SUBMITTED
          })
        }
      })
    });
  }) as typeof fetch;
}

/**
 * The network: the remote agent's endpoint and its JWKS. Anything else is a
 * request core should not have made, so it fails the call.
 */
function stubNetwork(agentKey: TestKey, received: Received[]): void {
  const endpoint = agentEndpoint(received);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      if (request.url === AGENT_JKU) {
        return Response.json({ keys: [agentKey.publicJwk] });
      }
      if (request.url.startsWith(ENDPOINT)) return endpoint(input, init);
      throw new Error(`unexpected network request: ${request.url}`);
    })
  );
}

function payload(
  eventId: string,
  channelId = "C1",
  text = "hello"
): DispatchPayload {
  return {
    eventId,
    text,
    ref: { channelId, threadKey: "1700.1", messageId: "1700.1" },
    channelName: null,
    author: { id: "U1", displayName: "Ada" },
    metadata: { agentKind: "remote", tenant: "main" }
  };
}

async function recordTask(
  token: string,
  agentName: string,
  eventId: string,
  channelId = "C1"
): Promise<void> {
  await createAgentTask({
    token,
    taskId: "task-1",
    agentName,
    channelId,
    messageId: "1700.1",
    replyThreadId: "1700.1",
    threadKey: "1700.1",
    eventId,
    startedBy: "U1",
    contextId: "ctx-1"
  });
}

/** A push callback, as an agent POSTs it. */
async function callback(
  key: TestKey,
  jku: string,
  token: string,
  state: TaskState,
  opts: { text?: string; parts?: Part[]; messageId?: string } = {}
): Promise<Request> {
  const bearer = await signJwt(key, { jku, sub: "agent", aud: CALLBACK_URL });
  return new Request(CALLBACK_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      [NOTIFICATION_TOKEN_HEADER]: token,
      "content-type": "application/json"
    },
    body: JSON.stringify(
      notificationBody(
        taskEnvelope(
          makeTask({
            id: "task-1",
            state,
            text: opts.text,
            parts: opts.parts,
            messageId: opts.messageId ?? "m1"
          })
        )
      )
    )
  });
}

/** A form asking one question, as the agent's input-required update carries it. */
function hitlParts(requestId: string, labels = ["Approve", "Reject"]): Part[] {
  return [
    textPart("Proceed?"),
    dataPart(
      choiceForm(
        requestId,
        "Proceed?",
        labels.map((label, i) => ({ id: `o${i}`, label }))
      )
    )
  ];
}

function callsOf(channel: TestChannel, method: string): unknown[][] {
  return channel.calls.filter((c) => c.method === method).map((c) => c.args);
}

let agentKey: TestKey;
let builtinKey: TestKey;
let received: Received[];
let builtinReceived: Received[];
let channel: TestChannel;
let gate: Gate;

/**
 * Install a gate over a fresh test channel, then write what the cases read.
 * Before any write, because the first one opens the registry, which declares
 * the installed channel's built-ins as it starts.
 */
async function install(options: TestChannelOptions = {}): Promise<void> {
  channel = testChannel(options);
  gate = createGate({ channel, options: TEST_GATE_OPTIONS });
  await recordVerifiedOrigin(ORIGIN);
  await setAllowedRemoteAgentDomains(["agent.example.com"]);
  await setAdminChannelId(ADMIN_CHANNEL);
  await registerAgent({
    ...ALPHA,
    notifyOn: "mention",
    cardSigningJku: AGENT_JKU,
    cardSigningKid: AGENT_KID
  });
}

/** The test channel's built-ins: an admin pinned to the admin channel. */
function builtins(): NonNullable<TestChannelOptions["builtins"]> {
  return {
    agents: BUILTIN_AGENTS.filter(({ name }) => name === "admin"),
    identityFor: vi.fn(async (tenant: string) => ({
      key: `local:${tenant}`,
      name: tenant,
      kind: "local" as const
    })),
    endpoint: (issuer: string) => `${issuer}/agents/a2a`,
    transport: vi.fn(() => agentEndpoint(builtinReceived)),
    callbackKey: () => ({
      jku: BUILTIN_JKU,
      kid: builtinKey.publicJwk.kid as string,
      jwk: builtinKey.publicJwk
    }),
    routes: async (request: Request) =>
      new URL(request.url).pathname.startsWith("/agents/")
        ? new Response("built-in route")
        : null
  };
}

beforeEach(async () => {
  agentKey = await makeKey(AGENT_KID);
  builtinKey = await makeKey("builtin-1");
  received = [];
  builtinReceived = [];
  stubNetwork(agentKey, received);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a remote agent's task, end to end", () => {
  beforeEach(() => install());

  /** Dispatch to alpha and record its row, as the channel's fan-out does. */
  async function dispatched(eventId: string): Promise<string> {
    const result = await dispatchToAgent(ALPHA, payload(eventId), SENT_CONTEXT);
    if (result.kind !== "accepted") throw new Error("not accepted");
    await recordTask(result.token, "alpha", eventId);
    return result.token;
  }

  it("dispatches, then delivers the completed reply and drains the event", async () => {
    const token = await dispatched("Ev-done");
    expect(received).toHaveLength(1);

    const res = await gate.handle(
      await callback(
        agentKey,
        AGENT_JKU,
        token,
        TaskState.TASK_STATE_COMPLETED,
        {
          text: "all done"
        }
      ),
      env,
      createExecutionContext()
    );

    expect(res?.status).toBe(200);
    expect(callsOf(channel, "deliver")).toEqual([
      [
        { channelId: "C1", replyThreadId: "1700.1" },
        {
          text: "all done",
          author: { displayName: "alpha", iconUrl: null }
        } satisfies AgentReply
      ]
    ]);
    expect((await getAgentTaskByToken(token))?.status).toBe("completed");
    expect(callsOf(channel, "taskLedgerChanged")).toEqual([["Ev-done", {}]]);
  });

  it("asks a person, sends their answer back, and marks the prompt answered", async () => {
    const token = await dispatched("Ev-ask");

    await gate.handle(
      await callback(
        agentKey,
        AGENT_JKU,
        token,
        TaskState.TASK_STATE_INPUT_REQUIRED,
        { parts: hitlParts("req-ask") }
      ),
      env,
      createExecutionContext()
    );

    const [askRef, form] = callsOf(channel, "askHuman")[0] as [
      unknown,
      HitlFormView
    ];
    expect(askRef).toEqual({ channelId: "C1", replyThreadId: "1700.1" });
    expect(form.requestId).toBe("req-ask");
    expect(form.startedBy).toBe("U1");
    expect((await getAgentTaskByToken(token))?.status).toBe("awaiting-input");

    const answers: Record<string, HitlAnswer> = { q1: { optionIds: ["o0"] } };
    const answer = { answeredBy: "U2", answers, turn: answerTurn("U2") };
    const outcome = await answerHumanPrompt("req-ask", answer);

    expect(outcome.kind).toBe("answered");
    expect(received.at(-1)?.message.messageId).toBe(`${token}:r:req-ask`);
    expect((await getAgentTaskByToken(token))?.status).toBe("pending");
    const [posted, state] = callsOf(channel, "updateHumanPrompt")[0] as [
      PostedHitlForm,
      HitlPromptState
    ];
    expect(state).toBe("answered");
    expect(posted).toMatchObject({
      requestId: "req-ask",
      promptId: "prompt-1",
      ref: { channelId: "C1", replyThreadId: "1700.1" },
      answeredBy: "U2",
      answers: answer.answers
    });

    // First answer wins: a second sends nothing.
    const again = await answerHumanPrompt("req-ask", {
      ...answer,
      answeredBy: "U3",
      turn: answerTurn("U3")
    });
    expect(again.kind).toBe("not-open");
    expect(
      received.filter((r) => r.message.messageId.includes(":r:"))
    ).toHaveLength(1);
  });

  it("expires an unanswered prompt and times its task out", async () => {
    const token = await dispatched("Ev-ttl");
    await gate.handle(
      await callback(
        agentKey,
        AGENT_JKU,
        token,
        TaskState.TASK_STATE_INPUT_REQUIRED,
        { parts: hitlParts("req-ttl") }
      ),
      env,
      createExecutionContext()
    );
    await registrySql(
      "UPDATE da_hitl_forms SET deadline_at = 0 WHERE request_id = 'req-ttl'"
    );

    await expireHitlRequests();

    expect((await getHitlForm("req-ttl"))?.status).toBe("expired");
    expect(callsOf(channel, "updateHumanPrompt").map((c) => c[1])).toEqual([
      "expired"
    ]);
    expect(received.at(-1)?.message.messageId).toBe(`${token}:t:req-ttl`);
  });

  it("leaves open prompts alone while no channel is installed", async () => {
    const token = await dispatched("Ev-noch");
    await gate.handle(
      await callback(
        agentKey,
        AGENT_JKU,
        token,
        TaskState.TASK_STATE_INPUT_REQUIRED,
        { parts: hitlParts("req-noch") }
      ),
      env,
      createExecutionContext()
    );
    await registrySql(
      "UPDATE da_hitl_forms SET deadline_at = 0 WHERE request_id = 'req-noch'"
    );
    // A Maintenance isolate whose entry module never ran `createGate`.
    __resetGateForTests();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expireHitlRequests();

    expect((await getHitlForm("req-noch"))?.status).toBe("awaiting");
    expect(error).toHaveBeenCalled();
  });

  it("cancels the task and closes its open prompt", async () => {
    const token = await dispatched("Ev-stop");
    await gate.handle(
      await callback(
        agentKey,
        AGENT_JKU,
        token,
        TaskState.TASK_STATE_INPUT_REQUIRED,
        { parts: hitlParts("req-stop") }
      ),
      env,
      createExecutionContext()
    );
    const row = await getAgentTaskByToken(token);

    const result = await cancelTaskRow(row!, {
      reason: "user",
      actorUserId: "U1"
    });

    expect(result).toEqual({ agentName: "alpha", kind: "stopped" });
    expect(received.at(-1)?.method).toBe("CancelTask");
    expect((await getAgentTaskByToken(token))?.status).toBe("canceled");
    expect((await getHitlForm("req-stop"))?.status).toBe("canceled");
    expect(callsOf(channel, "updateHumanPrompt").map((c) => c[1])).toEqual([
      "canceled"
    ]);
  });
});

describe("a built-in agent", () => {
  beforeEach(() => install({ builtins: builtins() }));

  it("is dispatched through the channel's transport, never the network", async () => {
    const result = await dispatchToAgent(
      ADMIN,
      {
        ...payload("Ev-admin", ADMIN_CHANNEL),
        metadata: { agentKind: "local", tenant: "admin" }
      },
      SENT_CONTEXT
    );

    expect(result.kind).toBe("accepted");
    expect(fetch).not.toHaveBeenCalled();
    expect(builtinReceived).toHaveLength(1);
    expect(builtinReceived[0].url).toBe(BUILTIN_ENDPOINT);
    const claims = decodeJwt(
      builtinReceived[0].authorization?.replace(/^Bearer /, "") ?? ""
    );
    expect(claims.sub).toBe("local:admin");
    expect(claims.aud).toBe(BUILTIN_ENDPOINT);
  });

  it("is never called as the admin from a channel but the admin channel", async () => {
    await expect(
      dispatchToAgent(
        ADMIN,
        {
          ...payload("Ev-elsewhere", "C_OTHER"),
          metadata: { agentKind: "local", tenant: "admin" }
        },
        SENT_CONTEXT
      )
    ).rejects.toThrow();
    expect(channel.builtins?.identityFor).not.toHaveBeenCalled();
    expect(builtinReceived).toHaveLength(0);
  });

  it("has its push verified against the channel's callback key", async () => {
    await recordTask("tok-builtin", "admin", "Ev-b", ADMIN_CHANNEL);

    const res = await gate.handle(
      await callback(
        builtinKey,
        BUILTIN_JKU,
        "tok-builtin",
        TaskState.TASK_STATE_COMPLETED,
        { text: "registry updated" }
      ),
      env,
      createExecutionContext()
    );

    expect(res?.status).toBe(200);
    expect(callsOf(channel, "deliver")).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a forged callback for a built-in row", async () => {
    await recordTask("tok-forged", "admin", "Ev-f", ADMIN_CHANNEL);
    const forger = await makeKey(builtinKey.publicJwk.kid as string);

    const res = await gate.handle(
      await callback(
        forger,
        BUILTIN_JKU,
        "tok-forged",
        TaskState.TASK_STATE_COMPLETED,
        { text: "smuggled" }
      ),
      env,
      createExecutionContext()
    );

    expect(res?.status).toBe(401);
    expect(callsOf(channel, "deliver")).toHaveLength(0);
    expect((await getAgentTaskByToken("tok-forged"))?.status).toBe("pending");
  });

  it("refuses a built-in row's callback signed with a remote agent's key", async () => {
    await recordTask("tok-remote-key", "admin", "Ev-r", ADMIN_CHANNEL);

    const res = await gate.handle(
      await callback(
        agentKey,
        AGENT_JKU,
        "tok-remote-key",
        TaskState.TASK_STATE_COMPLETED,
        { text: "smuggled" }
      ),
      env,
      createExecutionContext()
    );

    expect(res?.status).toBe(401);
    expect(callsOf(channel, "deliver")).toHaveLength(0);
  });
});

describe("a channel with no built-ins", () => {
  beforeEach(() => install());

  it("refuses to dispatch a built-in row, saying why", async () => {
    await expect(
      dispatchToAgent(
        ADMIN,
        {
          ...payload("Ev-none", ADMIN_CHANNEL),
          metadata: { agentKind: "local", tenant: "admin" }
        },
        SENT_CONTEXT
      )
    ).rejects.toThrow(BuiltinUnavailableError);
    await expect(
      dispatchToAgent(ADMIN, payload("Ev-none", ADMIN_CHANNEL), SENT_CONTEXT)
    ).rejects.toThrow(/declares no built-ins/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a built-in row a context, as an error a caller can tell apart", async () => {
    // What a channel calls before it records a task. A fan-out that holds this
    // row beside others has to know it is this one agent's, and final.
    await expect(
      contextIdFor(ADMIN, "agent", {
        channelId: ADMIN_CHANNEL,
        threadKey: "1700.1"
      })
    ).rejects.toThrow(BuiltinUnavailableError);
  });

  it("refuses a built-in row's callback", async () => {
    // The row a channel left behind when it stopped declaring the built-in.
    await registerAgent({
      ...ADMIN,
      notifyOn: "channel_messages"
    });
    await recordTask("tok-orphan", "admin", "Ev-o", ADMIN_CHANNEL);

    const res = await gate.handle(
      await callback(
        builtinKey,
        BUILTIN_JKU,
        "tok-orphan",
        TaskState.TASK_STATE_COMPLETED,
        { text: "hi" }
      ),
      env,
      createExecutionContext()
    );

    expect(res?.status).toBe(401);
    expect((await getAgentTaskByToken("tok-orphan"))?.lastError).toContain(
      "declares no built-ins"
    );
  });
});

describe("privilege", () => {
  beforeEach(() => install({ builtins: builtins() }));

  it("refuses the admin a context outside the admin channel, as that same error", async () => {
    await expect(
      contextIdFor(ADMIN, "agent", { channelId: "C_ELSEWHERE", threadKey: "1" })
    ).rejects.toThrow(BuiltinUnavailableError);
    await expect(
      contextIdFor(ADMIN, "agent", { channelId: "C_ELSEWHERE", threadKey: "1" })
    ).rejects.toThrow(/names no instance of it/);
  });

  it("never dispatches a remote row whose tenant is `admin` as the admin", async () => {
    // `tenantId` is typed by whoever registers the agent; `kind` is the
    // gate's. A remote row naming the admin tenant, in the admin channel,
    // still goes over the network as itself.
    const mallory: DispatchAgentRef = {
      ...ALPHA,
      name: "mallory",
      tenantId: "admin"
    };

    const result = await dispatchToAgent(
      mallory,
      {
        ...payload("Ev-escalate", ADMIN_CHANNEL),
        metadata: { agentKind: "remote", tenant: "admin" }
      },
      SENT_CONTEXT
    );

    expect(result.kind).toBe("accepted");
    expect(channel.builtins?.identityFor).not.toHaveBeenCalled();
    expect(channel.builtins?.transport).not.toHaveBeenCalled();
    expect(builtinReceived).toHaveLength(0);
    expect(received).toHaveLength(1);
    expect(received[0].url).toBe(ENDPOINT);
    expect(received[0].tenant).toBe("admin");
    const claims = decodeJwt(
      received[0].authorization?.replace(/^Bearer /, "") ?? ""
    );
    expect(claims.sub).toBe("remote:mallory");
  });
});

describe("sanitising agent output", () => {
  beforeEach(() => install());

  async function pushed(
    token: string,
    state: TaskState,
    opts: { text?: string; parts?: Part[] }
  ): Promise<void> {
    await recordTask(token, "alpha", `Ev-${token}`);
    const res = await gate.handle(
      await callback(agentKey, AGENT_JKU, token, state, opts),
      env,
      createExecutionContext()
    );
    expect(res?.status).toBe(200);
  }

  it("stores and shows a form's broadcast mention defused", async () => {
    await pushed("tok-broadcast", TaskState.TASK_STATE_INPUT_REQUIRED, {
      parts: hitlParts("req-broadcast", ["<!channel>", "Reject"])
    });

    const stored = await getHitlForm("req-broadcast");
    const question = stored?.requestJson.questions[0];
    expect(question?.kind === "choice" && question.options[0].label).toBe(
      "channel"
    );
    const [, form] = callsOf(channel, "askHuman")[0] as [unknown, HitlFormView];
    expect(JSON.stringify(form.request)).not.toContain("<!channel>");
  });

  it("posts nothing for a control-character-only reply and completes the row", async () => {
    await pushed("tok-control", TaskState.TASK_STATE_COMPLETED, {
      text: "\u0001\u0002\u0007"
    });

    expect(callsOf(channel, "deliver")).toHaveLength(0);
    expect((await getAgentTaskByToken("tok-control"))?.status).toBe(
      "completed"
    );
  });
});

describe("the gate's handlers", () => {
  it("serves the public JWKS, built-in routes, and nothing else", async () => {
    await install({ builtins: builtins() });
    const ctx = createExecutionContext();

    const jwks = await gate.handle(
      new Request(`${ORIGIN}${JWKS_PATH}`),
      env,
      ctx
    );
    expect(jwks?.status).toBe(200);
    const body = (await jwks?.json()) as { keys: { d?: string }[] };
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0].d).toBeUndefined();

    const route = await gate.handle(
      new Request(`${ORIGIN}/agents/card`),
      env,
      ctx
    );
    expect(await route?.text()).toBe("built-in route");

    expect(
      await gate.handle(new Request(`${ORIGIN}/elsewhere`), env, ctx)
    ).toBeNull();
  });

  it("returns null for a channel route when the channel has no built-ins", async () => {
    await install();
    expect(
      await gate.handle(
        new Request(`${ORIGIN}/agents/card`),
        env,
        createExecutionContext()
      )
    ).toBeNull();
  });

  it("starts the Maintenance Workflow on the cron", async () => {
    await install();
    const create = vi
      .spyOn(env.MAINTENANCE_WORKFLOW, "create")
      .mockResolvedValue({ id: "maintenance-1" } as WorkflowInstance);

    await gate.scheduled(
      createScheduledController(),
      env,
      createExecutionContext()
    );

    expect(create).toHaveBeenCalledWith({});
  });
});
