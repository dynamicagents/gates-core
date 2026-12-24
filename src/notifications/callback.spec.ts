import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { TaskState, type StreamResponse, type Task } from "@a2a-js/sdk";
import { registerAgent, updateAgent } from "../storage/agents.js";
import {
  recordVerifiedOrigin,
  setAllowedRemoteAgentDomains
} from "../storage/configs.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  completeAgentTask,
  markAgentTaskCanceled
} from "../storage/agent-tasks.js";
import { NOTIFICATION_TOKEN_HEADER } from "@dynamicagents/g2a-protocol";
import { handleAgentCallback } from "./callback.js";
import { NOTIFICATIONS_PATH } from "./path.js";
import type { AgentReply, ReplyRef } from "../contract/index.js";
import {
  installTestAdapter,
  type TestAdapter,
  useStorageReset
} from "../testing/index.js";
import { BUILTIN_AGENTS } from "../../test/helpers/builtins.js";
import { makeKey, signJwt, type TestKey } from "../../test/helpers/auth.js";
import {
  makeStatusUpdate,
  makeTask as buildTask,
  notificationBody,
  statusEnvelope,
  taskEnvelope
} from "../../test/helpers/a2a.js";

useStorageReset();

const JKU = "https://agent.example.com/.well-known/jwks.json";
const KID = "cb1";
const ISSUER = "https://gw.example.com";
const AUD = `${ISSUER}${NOTIFICATIONS_PATH}`;
const SUB = "custom:0:remoteagent";
const NTOK = "ntok-123";

/** Where the test adapter's built-ins publish their callback key. */
const builtinJwksUrl = (origin: string) => `${origin}/agents/jwks.json`;

/** One reply core handed the adapter, flattened for assertions. */
interface Posted {
  channel: string;
  text: string;
  thread_ts?: string;
  username?: string;
  icon_url?: string;
  failure?: AgentReply["failure"];
}

/** Every reply core delivered, oldest first. */
function posts(): Posted[] {
  return adapter.calls
    .filter((c) => c.method === "deliver")
    .map((c) => {
      const [ref, reply] = c.args as [ReplyRef, AgentReply];
      return {
        channel: ref.channelId,
        text: reply.text,
        thread_ts: ref.replyThreadId ?? undefined,
        username: reply.author.displayName,
        icon_url: reply.author.iconUrl ?? undefined,
        failure: reply.failure
      };
    });
}

/**
 * Stub fetch to serve the pinned JWKS; everything else 404s. `onJwks` runs
 * while the boundary is waiting on the agent's key host, before the keys are
 * served: the window an agent paces.
 */
function stubFetch(key: TestKey, opts: { onJwks?: () => Promise<void> } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url === JKU) {
        await opts.onJwks?.();
        return new Response(JSON.stringify({ keys: [key.publicJwk] }), {
          status: 200
        });
      }
      return new Response("not found", { status: 404 });
    })
  );
}

function makeTask(text: string): Task {
  return makeStatusTask(text, {
    state: TaskState.TASK_STATE_COMPLETED,
    messageId: "r1"
  });
}

/** Build a Task callback with an explicit state + status-message id. */
function makeStatusTask(
  text: string,
  opts: { state: TaskState; messageId?: string }
): Task {
  return buildTask({ state: opts.state, text, messageId: opts.messageId });
}

/**
 * A callback request carrying `response` as its body. v1.0 push notifications
 * are the protobuf-JSON of a `StreamResponse`, so the body is produced by the
 * generated encoder rather than hand-written — the same bytes a conformant
 * remote agent would POST.
 */
function envelopeRequest(
  bearer: string,
  token: string,
  response: StreamResponse
): Request {
  return rawCallbackRequest(bearer, token, notificationBody(response));
}

function callbackRequest(bearer: string, token: string, task: Task): Request {
  return envelopeRequest(bearer, token, taskEnvelope(task));
}

function rawCallbackRequest(
  bearer: string,
  token: string,
  body: unknown
): Request {
  return new Request(`${ISSUER}${NOTIFICATIONS_PATH}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      [NOTIFICATION_TOKEN_HEADER]: token,
      "content-type": "application/json"
    },
    body: JSON.stringify(body)
  });
}

let key: TestKey;

/** The token the remote signs its callbacks with. */
function agentBearer(): Promise<string> {
  return signJwt(key, { jku: JKU, sub: SUB, aud: AUD });
}

/** Push `task` as the remote does: signed with its pinned key. */
async function push(task: Task, token = NTOK): Promise<Response> {
  stubFetch(key);
  return handleAgentCallback(callbackRequest(await agentBearer(), token, task));
}

/** The built-ins' own signing key, which the adapter publishes as their callback key. */
let builtinKey: TestKey;
let adapter: TestAdapter;

beforeEach(async () => {
  key = await makeKey(KID);
  builtinKey = await makeKey("builtin-1");
  adapter = installTestAdapter({
    builtins: {
      agents: BUILTIN_AGENTS,
      callbackKey: (_env, origin) => ({
        jku: builtinJwksUrl(origin),
        kid: builtinKey.publicJwk.kid as string,
        jwk: builtinKey.publicJwk
      })
    }
  });
  await registerAgent({
    name: "remoteagent",
    kind: "remote",
    displayName: "Remote",
    a2aEndpoint: "https://agent.example.com/a2a",
    tenantId: "main",
    notifyOn: "mention",
    cardSigningJku: JKU,
    cardSigningKid: KID
  });
  await recordVerifiedOrigin(ISSUER);
  await setAllowedRemoteAgentDomains(["agent.example.com"]);
  await createAgentTask({
    token: NTOK,
    taskId: "task-1",
    agentName: "remoteagent",
    channelId: "C1",
    messageId: "1700.1",
    replyThreadId: null,
    threadKey: "1700.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "ctx-1"
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("handleAgentCallback", () => {
  it("verifies the callback, delivers the reply, and completes the task", async () => {
    const res = await push(makeTask("Hello from the agent"));

    expect(res.status).toBe(200);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({
      channel: "C1",
      text: "Hello from the agent"
    });
    expect((await getAgentTaskByToken(NTOK))?.status).toBe("completed");
  });

  it("delivers nothing for an empty reply but still completes (no-reply classification)", async () => {
    const res = await push(makeTask("   "));

    expect(res.status).toBe(200);
    expect(posts()).toHaveLength(0);
    expect((await getAgentTaskByToken(NTOK))?.status).toBe("completed");
  });

  it("drops a reply that lands after the task was canceled", async () => {
    // A stop (a person's, or the gate's processing deadline) ends the task
    // here even if the agent runs on. Its eventual reply must not reach the
    // thread, and the 200 is deliberate: it retires the remote's retry ladder
    // rather than inviting it to keep re-posting a verdict that won't change.
    await markAgentTaskCanceled(NTOK);

    const res = await push(makeTask("Too late — I finished anyway"));

    expect(res.status).toBe(200);
    expect(posts()).toHaveLength(0);
    expect((await getAgentTaskByToken(NTOK))?.status).toBe("canceled");
  });

  // The boundary reads the row before it verifies the callback, and verifying
  // waits on the agent's own key host, a wait the agent paces. A stop that lands
  // during it must still win, so the decision to post cannot rest on that read.
  it.each([
    {
      update: "a final reply",
      task: makeTask("Too late — I finished anyway")
    },
    {
      update: "a progress update",
      task: makeStatusTask("Still going after the stop", {
        state: TaskState.TASK_STATE_WORKING,
        messageId: "p1"
      })
    }
  ])(
    "drops $update when the stop lands while the callback is verified",
    async ({ task }) => {
      let stoppedMidFlight = false;
      stubFetch(key, {
        onJwks: async () => {
          stoppedMidFlight = (await markAgentTaskCanceled(NTOK)) !== null;
        }
      });
      const bearer = await signJwt(key, { jku: JKU, sub: SUB, aud: AUD });

      const res = await handleAgentCallback(
        callbackRequest(bearer, NTOK, task)
      );

      // The stop committed mid-flight, after the boundary's first read.
      expect(stoppedMidFlight).toBe(true);
      expect(res.status).toBe(200);
      expect(posts()).toHaveLength(0);
      expect((await getAgentTaskByToken(NTOK))?.status).toBe("canceled");
    }
  );

  it("rejects a callback whose token is signed for the wrong audience", async () => {
    stubFetch(key);
    const bearer = await signJwt(key, {
      jku: JKU,
      sub: SUB,
      aud: "https://evil.test/hook"
    });

    const res = await handleAgentCallback(
      callbackRequest(bearer, NTOK, makeTask("hi"))
    );

    expect(res.status).toBe(401);
    expect(posts()).toHaveLength(0);
    const row = await getAgentTaskByToken(NTOK);
    expect(row?.status).toBe("pending");
    // The reason is captured (still pending) so the deadline backstop can surface it.
    expect(row?.lastError).toContain("signature could not be verified");
  });

  it("goes by the gate's recorded address, not the host a callback arrived on", async () => {
    stubFetch(key);
    const elsewhere = `https://other-host.example.com${NOTIFICATIONS_PATH}`;
    const arriveElsewhere = async (aud: string) =>
      handleAgentCallback(
        new Request(
          elsewhere,
          callbackRequest(
            await signJwt(key, { jku: JKU, sub: SUB, aud }),
            NTOK,
            makeTask("hi")
          )
        )
      );

    expect((await arriveElsewhere(elsewhere)).status).toBe(401);
    expect(posts()).toHaveLength(0);
    expect((await arriveElsewhere(AUD)).status).toBe(200);
    expect(posts()).toHaveLength(1);
  });

  it("rejects a callback signed by a key other than the pinned one", async () => {
    const attacker = await makeKey(KID); // same kid, different key material
    stubFetch(key); // JWKS still serves the real pinned key
    const bearer = await signJwt(attacker, { jku: JKU, sub: SUB, aud: AUD });

    const res = await handleAgentCallback(
      callbackRequest(bearer, NTOK, makeTask("hi"))
    );

    expect(res.status).toBe(401);
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ["a body that is no envelope", { notAnEnvelope: true }],
    // Would crash on `status.state` if cast.
    ["a task with no status", { task: { id: "task-1", contextId: "c1" } }],
    // Advances no task lifecycle, so there is no snapshot to deliver.
    [
      "an artifactUpdate",
      {
        artifactUpdate: {
          taskId: "task-1",
          contextId: "c1",
          artifact: { artifactId: "a1", parts: [{ text: "chunk" }] }
        }
      }
    ]
  ])("400s %s, recording why and delivering nothing", async (_what, body) => {
    stubFetch(key);
    const res = await handleAgentCallback(
      rawCallbackRequest(await agentBearer(), NTOK, body)
    );

    expect(res.status).toBe(400);
    expect(posts()).toHaveLength(0);
    const row = await getAgentTaskByToken(NTOK);
    expect(row?.status).toBe("pending");
    expect(row?.lastError).toContain("not a valid A2A task notification");
  });

  it("delivers an intermediate (non-terminal) update, keeps the task pending, and does not drain the event", async () => {
    const res = await push(
      makeStatusTask("working on it", {
        state: TaskState.TASK_STATE_WORKING,
        messageId: "u1"
      })
    );

    expect(res.status).toBe(200);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ channel: "C1", text: "working on it" });
    const row = await getAgentTaskByToken(NTOK);
    // Row stays pending (the event has not drained) and the update is recorded for dedup.
    expect(row?.status).toBe("pending");
    expect(row?.receivedMessageIds).toBe("u1");
  });

  it("400s a non-terminal update missing a messageId and records the reason", async () => {
    // No status.message → no messageId to deduplicate an at-least-once retry on.
    const noIdTask = buildTask({ state: TaskState.TASK_STATE_WORKING });

    const res = await push(noIdTask);

    expect(res.status).toBe(400);
    expect(posts()).toHaveLength(0);
    const row = await getAgentTaskByToken(NTOK);
    expect(row?.status).toBe("pending");
    expect(row?.lastError).toContain("messageId");
  });

  it("dedupes a replayed intermediate update by messageId but delivers distinct ones", async () => {
    await push(
      makeStatusTask("step one", {
        state: TaskState.TASK_STATE_WORKING,
        messageId: "u1"
      })
    );
    // Same messageId again (at-least-once retry) → not re-posted.
    await push(
      makeStatusTask("step one", {
        state: TaskState.TASK_STATE_WORKING,
        messageId: "u1"
      })
    );
    // Distinct messageId → posted.
    await push(
      makeStatusTask("step two", {
        state: TaskState.TASK_STATE_WORKING,
        messageId: "u2"
      })
    );

    expect(posts().map((p) => p.text)).toEqual(["step one", "step two"]);
    const row = await getAgentTaskByToken(NTOK);
    expect(row?.status).toBe("pending");
    expect((row?.receivedMessageIds ?? "").split(",").sort()).toEqual([
      "u1",
      "u2"
    ]);
  });

  it("delivers intermediate updates then completes on the terminal Task", async () => {
    await push(
      makeStatusTask("searching…", {
        state: TaskState.TASK_STATE_WORKING,
        messageId: "u1"
      })
    );
    const res = await push(makeTask("final answer"));

    expect(res.status).toBe(200);
    expect(posts().map((p) => p.text)).toEqual(["searching…", "final answer"]);
    expect((await getAgentTaskByToken(NTOK))?.status).toBe("completed");
  });

  it("delivers a statusUpdate envelope, the delta form a v1.0 agent streams", async () => {
    // v1.0 push notifications carry a StreamResponse, so a conformant agent may
    // send a `statusUpdate` *delta* rather than a whole Task. It carries the same
    // taskId/contextId/status, so the delivery boundary must treat it the same.
    stubFetch(key);
    const bearer = await signJwt(key, { jku: JKU, sub: SUB, aud: AUD });

    await handleAgentCallback(
      envelopeRequest(
        bearer,
        NTOK,
        statusEnvelope(
          makeStatusUpdate({
            state: TaskState.TASK_STATE_WORKING,
            text: "thinking…",
            messageId: "u1"
          })
        )
      )
    );
    const res = await handleAgentCallback(
      envelopeRequest(
        bearer,
        NTOK,
        statusEnvelope(
          makeStatusUpdate({
            state: TaskState.TASK_STATE_COMPLETED,
            text: "all done",
            messageId: "u2"
          })
        )
      )
    );

    expect(res.status).toBe(200);
    expect(posts().map((p) => p.text)).toEqual(["thinking…", "all done"]);
    expect((await getAgentTaskByToken(NTOK))?.status).toBe("completed");
  });

  // A2A v1.0 gives a failing task no structured error, so its explanation is
  // prose shaped exactly like a reply: only the marker tells them apart. It must
  // never leak onto a successful reply, however apologetic, nor onto a cancel,
  // an outcome the user chose and the stop already said. A failure with nothing
  // to say is still delivered, for the adapter to word.
  const SORRY = "Sorry, I hit an unexpected error.";
  it.each([
    [
      "a silent failure",
      { state: TaskState.TASK_STATE_FAILED },
      [{ text: "", failure: { state: "failed" } }]
    ],
    [
      "a failure that explains itself",
      { state: TaskState.TASK_STATE_FAILED, text: SORRY },
      [{ text: SORRY, failure: { state: "failed" } }]
    ],
    [
      "a rejection, told apart from a failure",
      { state: TaskState.TASK_STATE_REJECTED, text: "I won't do that." },
      [{ text: "I won't do that.", failure: { state: "rejected" } }]
    ],
    [
      "a successful reply, unmarked",
      { state: TaskState.TASK_STATE_COMPLETED, text: SORRY },
      [{ text: SORRY, failure: undefined }]
    ],
    [
      "a cancel that says something, unmarked",
      { state: TaskState.TASK_STATE_CANCELED, text: "partial work" },
      [{ text: "partial work", failure: undefined }]
    ],
    [
      "a silent cancel, as nothing",
      { state: TaskState.TASK_STATE_CANCELED },
      []
    ]
  ])("ends the task and delivers %s", async (_what, status, delivered) => {
    const res = await push(buildTask({ ...status, messageId: "end-1" }));

    expect(res.status).toBe(200);
    expect(posts().map(({ text, failure }) => ({ text, failure }))).toEqual(
      delivered
    );
    expect((await getAgentTaskByToken(NTOK))?.status).toBe("completed");
  });

  it("404s an unknown notification token", async () => {
    const res = await push(makeTask("hi"), "nope");
    expect(res.status).toBe(404);
    expect(posts()).toHaveLength(0);
  });

  it("is a no-op on a task already completed (replay/duplicate callback)", async () => {
    await completeAgentTask(NTOK); // pretend a prior callback already ran

    const res = await push(makeTask("hi"));
    expect(res.status).toBe(200);
    expect(posts()).toHaveLength(0);
  });

  it("401s a request missing credentials", async () => {
    stubFetch(key);
    const req = new Request(`${ISSUER}${NOTIFICATIONS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeTask("hi"))
    });
    const res = await handleAgentCallback(req);
    expect(res.status).toBe(401);
  });
});

describe("handleAgentCallback — a built-in's callback", () => {
  /**
   * The bearer a built-in signs: the built-ins' own key, naming the `jku`
   * their card advertises on this origin.
   */
  async function builtinBearer(jku = builtinJwksUrl(ISSUER)): Promise<string> {
    return signJwt(builtinKey, { jku, sub: "local:admin", aud: AUD });
  }

  async function adminTask(token: string, channelId = "C-admin") {
    await createAgentTask({
      token,
      taskId: `${token}-task`,
      agentName: "admin",
      channelId,
      messageId: "1700.1",
      replyThreadId: null,
      threadKey: "1700.1",
      eventId: `Ev-${token}`,
      startedBy: "U1",
      contextId: "ctx-1"
    });
  }

  it("verifies it against this Worker's own key, with no JWKS fetch", async () => {
    stubFetch(key);
    await adminTask("builtin-ok");

    const res = await handleAgentCallback(
      callbackRequest(
        await builtinBearer(),
        "builtin-ok",
        makeTask("registry updated")
      )
    );

    expect(res.status).toBe(200);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].text).toBe("registry updated");
    expect((await getAgentTaskByToken("builtin-ok"))?.status).toBe("completed");
    // `stubFetch` 404s anything but the remote's JWKS, so a fetch of our own
    // `jku` would have failed the verification above.
  });

  it("refuses one signed by any other key", async () => {
    stubFetch(key);
    await adminTask("builtin-forged");
    const other = await makeKey("not-ours");

    const res = await handleAgentCallback(
      callbackRequest(
        // Our `jku` and our `kid`, so only the signature is wrong.
        await signJwt(other, {
          kid: builtinKey.publicJwk.kid as string,
          jku: builtinJwksUrl(ISSUER),
          sub: SUB,
          aud: AUD
        }),
        "builtin-forged",
        makeTask("smuggled reply")
      )
    );

    expect(res.status).toBe(401);
    expect(posts()).toHaveLength(0);
    expect((await getAgentTaskByToken("builtin-forged"))?.status).toBe(
      "pending"
    );
  });

  it("refuses one naming a `jku` other than the built-ins' own", async () => {
    stubFetch(key);
    await adminTask("builtin-jku");

    const res = await handleAgentCallback(
      callbackRequest(
        await builtinBearer(JKU),
        "builtin-jku",
        makeTask("smuggled reply")
      )
    );

    expect(res.status).toBe(401);
    expect(posts()).toHaveLength(0);
  });

  it("renders the admin under the avatar and display name it chose", async () => {
    stubFetch(key);
    await updateAgent("admin", {
      displayName: "Ops Bot",
      iconUrl: "https://gw.example.com/icons/admin/abc123.jpg"
    });
    await adminTask("admin-ws-token", "C-admin");

    await handleAgentCallback(
      callbackRequest(
        await builtinBearer(),
        "admin-ws-token",
        makeTask("registry updated")
      )
    );

    expect(posts()).toHaveLength(1);
    expect(posts()[0].username).toBe("Ops Bot");
    expect(posts()[0].icon_url).toBe(
      "https://gw.example.com/icons/admin/abc123.jpg"
    );
  });

  it("renders the admin as the adapter declares it when it chose nothing", async () => {
    stubFetch(key);
    await adminTask("admin-plain-token", "C-admin");

    await handleAgentCallback(
      callbackRequest(
        await builtinBearer(),
        "admin-plain-token",
        makeTask("registry updated")
      )
    );

    expect(posts()).toHaveLength(1);
    expect(posts()[0].username).toBe("Agents Admin");
    expect(posts()[0].icon_url).toBeUndefined();
  });

  it("sanitizes a built-in's reply before posting (defangs broadcast sequences)", async () => {
    stubFetch(key);
    await adminTask("builtin-sanitize");

    // A built-in still relays untrusted model output.
    await handleAgentCallback(
      callbackRequest(
        await builtinBearer(),
        "builtin-sanitize",
        makeTask("hey <!channel> listen")
      )
    );

    expect(posts()).toHaveLength(1);
    expect(posts()[0].text).toBe("hey channel listen");
  });
});
