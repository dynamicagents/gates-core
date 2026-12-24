import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  AgentCard,
  Message,
  SendMessageResponse,
  Task,
  TaskState
} from "@a2a-js/sdk";
import { decodeJwt, jwtVerify } from "jose";
import {
  buildAgentInstanceKey,
  buildContextId,
  buildDispatchId,
  cancelAgentTask,
  contextIdFor,
  dispatchToAgent,
  joinAgentTask,
  resumeAgentTask,
  timeoutAgentTask,
  type DispatchAgentRef,
  type DispatchPayload
} from "./index.js";
import type { TurnAuthor } from "./turn.js";
import { IDENTITY_CLAIM } from "../auth/outbound.js";
import { buildAgentCard } from "../a2a/card.js";
import { InvalidEndpointError } from "../a2a/endpoint.js";
import { HITL_TIMEOUT_TYPE } from "../hitl/protocol.js";
import { dataPart, partsText, textPart } from "../a2a/parts.js";
import { registerAgent } from "../storage/agents.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  suspendForInput
} from "../storage/agent-tasks.js";
import {
  createHitlForm,
  getHitlForm,
  type HitlFormRow
} from "../storage/hitl-forms.js";
import {
  recordVerifiedOrigin,
  setAllowedRemoteAgentDomains
} from "../storage/configs.js";
import {
  installTestAdapter,
  type TestAdapter,
  useStorageReset
} from "../testing/index.js";
import { importGatePublicKey } from "../../test/helpers/auth.js";
import { agentMessage, makeTask } from "../../test/helpers/a2a.js";
import { ANSWER_TURN, choiceForm } from "../../test/helpers/hitl.js";

/**
 * Dispatch to a remote agent: the token, the tenant, the turn, and the task's
 * continuations. The built-in path is the conformance spec's, through the test
 * adapter's built-ins; the real built-ins are the deploying gate's.
 */

useStorageReset();

const author = (id: string): TurnAuthor => ({ id, displayName: null });

/**
 * The `contextId` a spec hands `dispatchToAgent`, where which one it is does
 * not matter: the adapter decides it before the dispatch (`contextIdFor`), and
 * the dispatch sends what it is given.
 */
const SENT_CONTEXT = "agent=test&channel=C1";

/** The instant the test adapter reads off every message id. */
const AT = new Date(0).toISOString();

const ENDPOINT = "https://remote.example.com/a2a";

interface RemotePost {
  /** Where the request actually went — the POST target, not what was stored. */
  url: string;
  authorization: string | null;
  message: Message;
  /** Which agent at the endpoint the request addressed (A2A §8.3.2). */
  tenant: string | undefined;
}

/**
 * Record a captured A2A POST. The message arrives as protobuf-JSON, so it is
 * decoded through the generated codec — the specs then assert against the same
 * typed shape the gate sent.
 */
async function readRpc(
  request: Request,
  posts: RemotePost[]
): Promise<{ id?: unknown; method?: string }> {
  const rpc = (await request.clone().json()) as {
    id?: unknown;
    method?: string;
    params?: { message?: unknown; tenant?: string };
  };
  posts.push({
    url: request.url,
    authorization: request.headers.get("authorization"),
    message: Message.fromJSON(rpc.params?.message ?? {}),
    tenant: rpc.params?.tenant
  });
  return rpc;
}

function stubRemote(
  posts: RemotePost[],
  /** Card fetches the remote received — expected to stay empty at dispatch. */
  gets?: string[]
) {
  const card = buildAgentCard({
    name: "Remote",
    description: "remote dispatch test agent",
    url: ENDPOINT
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const method = request.method.toUpperCase();
      if (method === "GET") gets?.push(request.url);
      if (method === "POST") {
        const rpc = await readRpc(request, posts);
        // `CancelTask` answers with the Task itself; `SendMessage` answers with
        // a SendMessageResponse envelope. v1.0 gave the two distinct result
        // shapes, so the stub has to branch on the method.
        if (rpc.method === "CancelTask") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: Task.toJSON(
              makeTask({
                id: "task-9",
                contextId: "reply",
                state: TaskState.TASK_STATE_CANCELED
              })
            )
          });
        }
        // Async contract: a remote returns a Task ack immediately, not a reply.
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: SendMessageResponse.toJSON({
            payload: {
              $case: "task",
              value: makeTask({
                id: "task-remote-1",
                contextId: "reply",
                state: TaskState.TASK_STATE_SUBMITTED
              })
            }
          })
        });
      }
      return Response.json(AgentCard.toJSON(card));
    })
  );
}

function stubRemoteContractViolation(posts: RemotePost[]) {
  const card = buildAgentCard({
    name: "Remote",
    description: "remote dispatch test agent",
    url: ENDPOINT
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const method = request.method.toUpperCase();
      if (method === "POST") {
        const rpc = await readRpc(request, posts);
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: SendMessageResponse.toJSON({
            payload: {
              $case: "message",
              value: agentMessage("sync reply", { contextId: "reply" })
            }
          })
        });
      }
      return Response.json(AgentCard.toJSON(card));
    })
  );
}

/** A remote whose card resolves but whose POST answers with a JSON-RPC error. */
function stubRemoteRpcError(code: number, posts: RemotePost[]) {
  const card = buildAgentCard({
    name: "Remote",
    description: "remote dispatch test agent",
    url: ENDPOINT
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const method = request.method.toUpperCase();
      if (method === "POST") {
        const rpc = await readRpc(request, posts);
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          error: { code, message: "refused" }
        });
      }
      return Response.json(AgentCard.toJSON(card));
    })
  );
}

let adapter: TestAdapter;

beforeEach(() => {
  adapter = installTestAdapter();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What core said in the gate's own voice, oldest first. */
function notices(): unknown[] {
  return adapter.calls
    .filter((c) => c.method === "notify")
    .map((c) => c.args[1]);
}

/** The ledger nudges core sent the adapter, oldest first. */
function ledgerSignals(): unknown[][] {
  return adapter.calls
    .filter((c) => c.method === "taskLedgerChanged")
    .map((c) => c.args);
}

// A built-in is a core tenant on this Worker, called the way a remote agent is
// — signed token, accept-first `SendMessage` — but handed to the mounted A2A
// endpoint in-process. Core's edge still fetches the gate's JWKS to verify
// the token, which `stubOutbound` routes back into this Worker.
/**
 * The `contextId` each scope gives, from one message. Literals, not references:
 * the agent keeps a session per value, so a changed shape is a change every
 * agent sees, and has to be typed twice to happen.
 */
describe("buildContextId", () => {
  // A reply in a thread: its channel and its thread key.
  const WHERE = { channelId: "C1", threadKey: "1700.1" };

  it("gives each scope its shape, always starting with the caller's key", () => {
    const remote = { key: "remote:alpha" };
    expect(buildContextId(remote, "agent", WHERE)).toBe("agent=remote%3Aalpha");
    expect(buildContextId(remote, "channel", WHERE)).toBe(
      "agent=remote%3Aalpha&channel=C1"
    );
    expect(buildContextId(remote, "thread", WHERE)).toBe(
      "agent=remote%3Aalpha&channel=C1&thread=1700.1"
    );
  });

  it("encodes each part, so no value can spell the next part's name", () => {
    expect(
      buildContextId({ key: "remote:a&b=c" }, "thread", {
        channelId: "C&1",
        threadKey: "1=2"
      })
    ).toBe("agent=remote%3Aa%26b%3Dc&channel=C%261&thread=1%3D2");
  });
});

describe("contextIdFor", () => {
  it("resolves the identity the agent is called as in that channel", async () => {
    expect(
      await contextIdFor(
        {
          name: "alpha",
          kind: "remote",
          a2aEndpoint: ENDPOINT,
          tenantId: "main"
        },
        "channel",
        { channelId: "C1", threadKey: "1700.1" }
      )
    ).toBe("agent=remote%3Aalpha&channel=C1");
  });
});

describe("dispatchToAgent (remote)", () => {
  it("namespaces remote identity and context per logical agent instance", async () => {
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    const posts: RemotePost[] = [];
    stubRemote(posts);

    const alpha: DispatchAgentRef = {
      name: "alpha",
      kind: "remote",
      a2aEndpoint: ENDPOINT,
      tenantId: "main"
    };
    const beta: DispatchAgentRef = { ...alpha, name: "beta" };
    const alphaPayload: DispatchPayload = {
      eventId: "Ev-alpha",
      text: "first",
      ref: {
        channelId: "C_SHARED",
        threadKey: "171813.100",
        messageId: "171813.100"
      },
      channelName: "general",
      author: author("U1"),
      metadata: { agentKind: "remote", tenant: "main" }
    };
    const betaPayload: DispatchPayload = {
      eventId: "Ev-beta",
      text: "second",
      ref: {
        channelId: "C_SHARED",
        threadKey: "171813.100",
        messageId: "171813.200"
      },
      channelName: null,
      author: { ...author("U2"), displayName: "Grace" },
      metadata: { agentKind: "remote", tenant: "main" }
    };
    // Decided before the dispatch, as the adapter's workflow does.
    const alphaContext = await contextIdFor(alpha, "channel", alphaPayload.ref);
    const betaContext = await contextIdFor(beta, "channel", betaPayload.ref);

    await dispatchToAgent(alpha, alphaPayload, alphaContext);
    await dispatchToAgent(beta, betaPayload, betaContext);

    expect(posts).toHaveLength(2);
    expect(posts[0].authorization?.startsWith("Bearer ")).toBe(true);
    expect(posts[1].authorization?.startsWith("Bearer ")).toBe(true);
    expect(posts[0].message.contextId).toBe(alphaContext);
    expect(posts[1].message.contextId).toBe(betaContext);
    expect(posts[0].message.contextId).not.toBe(posts[1].message.contextId);
    expect(posts[0].message.contextId).toContain(
      encodeURIComponent("remote:alpha")
    );
    expect(posts[1].message.contextId).toContain(
      encodeURIComponent("remote:beta")
    );
    // messageId is the deterministic dispatch id — a compact 19-char base36 hash
    // of {eventId}:{instanceKey}, so a retried dispatch is dedupable by the remote
    // rather than appended twice, and it leaks neither the event id nor the key.
    expect(posts[0].message.messageId).toMatch(/^[0-9a-z]{19}$/);
    expect(posts[1].message.messageId).toMatch(/^[0-9a-z]{19}$/);
    expect(posts[0].message.messageId).not.toBe(posts[1].message.messageId);
    // Determinism: recomputing from the same inputs yields the same id.
    expect(
      await buildDispatchId("Ev-alpha", {
        name: "alpha",
        kind: "remote"
      })
    ).toBe(posts[0].message.messageId);
    // No structured provenance on the wire — who/where/when is inlined into the
    // turn text by the Gate. Metadata carries only routing extras.
    expect(posts[0].message.metadata).toMatchObject({
      agentKind: "remote"
    });
    expect(posts[0].message.metadata).not.toHaveProperty("provenance");
    expect(partsText(posts[0].message.parts)).toBe(
      `<turn from="U1" id="U1" channel="general" ` + `at="${AT}">first</turn>`
    );
    // Beta's caller has a display name and no resolved channel → id fallback.
    expect(partsText(posts[1].message.parts)).toBe(
      `<turn from="Grace" id="U2" channel="C_SHARED" ` +
        `at="${AT}">second</turn>`
    );

    const tokenA = posts[0].authorization?.split(" ")[1] ?? "";
    const tokenB = posts[1].authorization?.split(" ")[1] ?? "";
    const [{ payload: payloadA }, { payload: payloadB }] = await Promise.all([
      jwtVerify(tokenA, await importGatePublicKey(), {
        issuer: "https://gate.test",
        audience: ENDPOINT,
        algorithms: ["EdDSA"]
      }),
      jwtVerify(tokenB, await importGatePublicKey(), {
        issuer: "https://gate.test",
        audience: ENDPOINT,
        algorithms: ["EdDSA"]
      })
    ]);

    expect(payloadA.sub).toBe("remote:alpha");
    expect(payloadB.sub).toBe("remote:beta");
    expect(payloadA[IDENTITY_CLAIM]).toMatchObject({
      key: "remote:alpha",
      name: "alpha",
      kind: "remote"
    });
    expect(payloadB[IDENTITY_CLAIM]).toMatchObject({
      key: "remote:beta",
      name: "beta",
      kind: "remote"
    });
  });

  it("returns contract_violation when required Task acceptance/id is missing", async () => {
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    const posts: RemotePost[] = [];
    stubRemoteContractViolation(posts);

    const result = await dispatchToAgent(
      {
        name: "remote-bad",
        kind: "remote",
        a2aEndpoint: ENDPOINT,
        tenantId: "main"
      },
      {
        eventId: "Ev-bad-remote",
        text: "hello",
        ref: {
          channelId: "C1",
          threadKey: "171813.100",
          messageId: "171813.100"
        },
        channelName: "general",
        author: author("U1"),
        metadata: {
          agentKind: "remote",
          tenant: "main"
        }
      },
      SENT_CONTEXT
    );

    expect(result.kind).toBe("error_reply");
    if (result.kind === "error_reply") {
      expect(result.text).toContain("required task acknowledgment");
    }
    expect(posts).toHaveLength(1);
  });

  const protocolDispatch = () =>
    dispatchToAgent(
      {
        name: "remote-refuser",
        kind: "remote",
        a2aEndpoint: ENDPOINT,
        tenantId: "main"
      },
      {
        eventId: "Ev-protocol-remote",
        text: "hello",
        ref: {
          channelId: "C1",
          threadKey: "171813.100",
          messageId: "171813.100"
        },
        channelName: "general",
        author: author("U1"),
        metadata: {
          agentKind: "remote",
          tenant: "main"
        }
      },
      SENT_CONTEXT
    );

  it("reports a version mismatch specifically, without throwing", async () => {
    // The migration case: an agent still on A2A v0.3 must be named as such,
    // not retried until it degrades into the generic "unreachable" notice.
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    const posts: RemotePost[] = [];
    stubRemoteRpcError(-32009, posts);

    const result = await protocolDispatch();

    expect(result.kind).toBe("error_reply");
    if (result.kind === "error_reply") {
      expect(result.text).toContain("A2A v1.0");
      expect(result.text).toContain("remote-refuser");
      expect(result.text).toContain("contact the agent developer");
    }
    expect(posts).toHaveLength(1); // sent once — no retry
  });

  it("says a push-less agent cannot be used at all, not 'try again'", async () => {
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    stubRemoteRpcError(-32003, []);

    const result = await protocolDispatch();

    expect(result.kind).toBe("error_reply");
    if (result.kind === "error_reply") {
      expect(result.text).toContain("push notifications");
      expect(result.text).toContain("can't be used with the gate");
    }
  });

  it("throws on -32603 so the workflow step still retries", async () => {
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    stubRemoteRpcError(-32603, []);

    await expect(protocolDispatch()).rejects.toThrow();
  });
});

describe("buildAgentInstanceKey", () => {
  it("is `{kind}:{name}`", () => {
    // Pinned deliberately, because this string is durable state on the *other*
    // side of the wire: it travels as `identity.key` and a remote agent names
    // its Durable Object from it. Any change to the format re-keys every remote
    // agent and their per-caller memory starts empty.
    //
    // It has changed twice: `kind` went from `custom` to `remote`, and the
    // workspace segment that sat between the two halves went away with the
    // concept. Both were deliberate, and both cost every remote agent its
    // per-caller memory. This assertion is here so the next such change is a
    // decision rather than a discovery.
    expect(buildAgentInstanceKey({ kind: "remote", name: "alpha" })).toBe(
      "remote:alpha"
    );
    expect(buildAgentInstanceKey({ kind: "local", name: "admin" })).toBe(
      "local:admin"
    );
  });
});

/**
 * The tenant: which agent at an endpoint a dispatch is for.
 *
 * One host serves several agents over one endpoint, so the URL alone does not
 * identify one. Everything here is about the tenant reaching the remote intact
 * and being bound to the token that carries it.
 */
describe("dispatchToAgent (tenant)", () => {
  const dispatchAs = async (tenantId: string, posts: RemotePost[]) => {
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    stubRemote(posts);
    return dispatchToAgent(
      {
        name: "alpha",
        kind: "remote",
        a2aEndpoint: ENDPOINT,
        tenantId
      },
      {
        eventId: "Ev-tenant",
        text: "hello",
        ref: { channelId: "C1", threadKey: "1.1", messageId: "1.1" },
        channelName: "general",
        author: author("U1"),
        metadata: {
          agentKind: "remote",
          tenant: "main"
        }
      },
      SENT_CONTEXT
    );
  };

  it("sends the registered tenant on the request", async () => {
    // Spec §8.3.2: the client must send the tenant the selected interface
    // declared. The remote refuses a request naming none.
    const posts: RemotePost[] = [];
    await dispatchAs("proactive", posts);

    expect(posts.at(-1)?.tenant).toBe("proactive");
  });

  it("binds the same tenant into the gate token", async () => {
    // The body says which agent; the token says which agent the gate
    // authorized. If these could disagree, `tenant` would be an unauthenticated
    // field and a token for one agent would work against any sibling — the
    // remote compares them precisely because both share one `aud`.
    const posts: RemotePost[] = [];
    await dispatchAs("proactive", posts);

    const token = posts.at(-1)?.authorization?.replace(/^Bearer /, "") ?? "";
    const claims = decodeJwt(token);
    // Spelled out rather than imported from `TENANT_CLAIM` on purpose, though
    // no longer for the original reason. Both sides now derive this key from
    // `@dynamicagents/g2a-protocol`, so asserting through the constant would no
    // longer let a rename pass while remotes 401 — the rename would reach the
    // remote too.
    //
    // It stays a literal because this is the one *end-to-end* assertion: it
    // reads the token off a real dispatch and checks the bytes on the wire. A
    // unit test proves the minter uses the package; this proves what actually
    // left the building.
    expect(claims["https://dynamicagents.dev/tenant"]).toBe("proactive");
    expect(claims.aud).toBe(ENDPOINT);
  });

  it("posts to the registered endpoint and audiences that same URL", async () => {
    // The two halves of one fact, asserted together on purpose.
    //
    // These used to come from different places: the request went wherever the
    // agent's live card advertised, while `aud` was computed from the string an
    // admin typed at registration. They agreed only when those coincided, so an
    // agent on any path but the guessed one got a correctly-addressed request
    // carrying an audience naming somewhere else — a 401 on every dispatch,
    // from a mismatch neither side could see. Registration resolves the
    // endpoint from the card once; both now read that single stored value.
    //
    // `/api/v2/agent` rather than `/a2a` because a convention that is only ever
    // exercised at its default value is not a convention that has been tested.
    const custom = "https://remote.example.com/api/v2/agent";
    const posts: RemotePost[] = [];
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    stubRemote(posts);

    await dispatchToAgent(
      {
        name: "alpha",
        kind: "remote",
        a2aEndpoint: custom,
        tenantId: "generic"
      },
      {
        eventId: "Ev-path",
        text: "hello",
        ref: { channelId: "C1", threadKey: "1.1", messageId: "1.1" },
        channelName: "general",
        author: author("U1"),
        metadata: {
          agentKind: "remote",
          tenant: "main"
        }
      },
      SENT_CONTEXT
    );

    const sent = posts.at(-1);
    expect(sent?.url).toBe(custom);
    const claims = decodeJwt(
      sent?.authorization?.replace(/^Bearer /, "") ?? ""
    );
    expect(claims.aud).toBe(custom);
  });

  it("does not re-download the agent card on every send", async () => {
    // The card is fetched and verified once, at registration, and the endpoint
    // it named is stored. Re-resolving per dispatch would re-read an unverified
    // document, which is what let the POST target drift away from the audience
    // — and it cost a round trip on every turn.
    const gets: string[] = [];
    const posts: RemotePost[] = [];
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    stubRemote(posts, gets);

    await dispatchToAgent(
      {
        name: "alpha",
        kind: "remote",
        a2aEndpoint: ENDPOINT,
        tenantId: "generic"
      },
      {
        eventId: "Ev-nofetch",
        text: "hello",
        ref: { channelId: "C1", threadKey: "1.1", messageId: "1.1" },
        channelName: "general",
        author: author("U1"),
        metadata: {
          agentKind: "remote",
          tenant: "main"
        }
      },
      SENT_CONTEXT
    );

    expect(posts.length).toBe(1);
    expect(gets).toEqual([]);
  });

  it("dispatches a custom agent over HTTP even when its tenant names a built-in", async () => {
    // The escalation guard. `tenantId` is typed in the admin channel at
    // registration, so if it alone decided local-vs-remote, registering a
    // remote agent as tenant `admin` would route the call into this gate's
    // own AdminAgent Durable Object — with the gate's own tools and
    // permissions. `kind` decides that, and `kind` is never admin-supplied.
    const posts: RemotePost[] = [];
    const result = await dispatchAs("admin", posts);

    // It went out over HTTP: a local dispatch would have contacted nothing.
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.at(-1)?.tenant).toBe("admin");
    expect(posts.at(-1)?.authorization).toMatch(/^Bearer /);
    expect(result.kind).toBe("accepted");
  });
});

describe("cancelAgentTask", () => {
  it("signs a gate JWT and cancels a remote task", async () => {
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    const posts: RemotePost[] = [];
    stubRemote(posts);

    const out = await cancelAgentTask(
      {
        name: "alpha",
        kind: "remote",
        a2aEndpoint: ENDPOINT,
        tenantId: "main"
      },
      "task-9",
      "C1"
    );
    expect(out.kind).toBe("canceled");
    expect(posts.at(-1)?.authorization).toMatch(/^Bearer /);
  });
});

// The TTL-timeout continuation: when a HITL prompt expires with no answer, the
// gate continues the parked task with a HITL_TIMEOUT DataPart so the agent can
// finalize. This exercises sendTaskContinuation against a custom agent over HTTP,
// which the human-answer path (resumeAgentTask) shares.
describe("timeoutAgentTask (remote continuation)", () => {
  const TOKEN = "tok-timeout";
  const TASK_ID = "task-1";
  const CONTEXT_ID = "C1:1700.1";
  const REQUEST_ID = "req-timeout-1";

  // Register a custom (remote) agent, record its dispatched task, and park it on an
  // open HITL prompt — the exact state a timeout sweep continues from. Returns the
  // persisted request row that timeoutAgentTask consumes.
  async function setupParkedRow(): Promise<HitlFormRow> {
    await registerAgent({
      name: "alpha",
      kind: "remote",
      a2aEndpoint: ENDPOINT,
      tenantId: "main",
      notifyOn: "mention"
    });
    await createAgentTask({
      token: TOKEN,
      taskId: TASK_ID,
      agentName: "alpha",
      channelId: "C1",
      messageId: "1700.1",
      replyThreadId: "1700.1",
      threadKey: "1700.1",
      eventId: "Ev-timeout",
      startedBy: "U1",
      contextId: "ctx-1"
    });
    // pending → awaiting-input: the task is suspended while the prompt is open.
    await suspendForInput(TOKEN);
    await createHitlForm({
      requestId: REQUEST_ID,
      token: TOKEN,
      taskId: TASK_ID,
      contextId: CONTEXT_ID,
      agentName: "alpha",
      channelId: "C1",
      replyThreadId: "1700.1",
      request: choiceForm(REQUEST_ID),
      deadlineAt: Math.floor(Date.now() / 1000) - 1
    });
    const row = await getHitlForm(REQUEST_ID);
    if (!row) throw new Error("failed to seed HITL request row");
    return row;
  }

  beforeEach(async () => {
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
  });

  it("continues the paused task with a timeout DataPart, then un-parks it on accept", async () => {
    const posts: RemotePost[] = [];
    stubRemote(posts);
    const row = await setupParkedRow();

    await timeoutAgentTask(row);

    expect(posts).toHaveLength(1);
    const msg = posts[0].message;
    // Authorized as the signed gate identity (SYSTEM_CALLER never crosses the
    // remote boundary — only the gate-agent JWT does).
    expect(posts[0].authorization?.startsWith("Bearer ")).toBe(true);
    // A2A multi-turn: continue the same task on the same thread of conversation.
    expect(msg.taskId).toBe(TASK_ID);
    expect(msg.contextId).toBe(CONTEXT_ID);
    expect(msg.referenceTaskIds).toEqual([TASK_ID]);
    // Deterministic, request-scoped messageId so a retried timeout dedupes at the remote.
    expect(msg.messageId).toBe(`${TOKEN}:t:${REQUEST_ID}`);
    // Carries the HITL timeout signal (human-readable text part + structured data part).
    expect(msg.parts).toEqual([
      textPart("(No response was received within the allotted time.)"),
      dataPart({ type: HITL_TIMEOUT_TYPE, requestId: REQUEST_ID })
    ]);
    // Only routing extras on the wire — no caller/permission context. Both
    // facts travel: where the agent runs, and which agent it is.
    expect(msg.metadata).toEqual({
      agentKind: "remote",
      tenant: "main"
    });

    // Accepted → the row is un-parked (awaiting-input → pending) so the resumed
    // turn's terminal callback is honored on the same task row.
    expect((await getAgentTaskByToken(TOKEN))?.status).toBe("pending");
  });

  it("reuses a stable messageId across an at-least-once retry and only un-parks once", async () => {
    const posts: RemotePost[] = [];
    stubRemote(posts);
    const row = await setupParkedRow();

    await timeoutAgentTask(row);
    await timeoutAgentTask(row); // same timeout redelivered

    expect(posts).toHaveLength(2);
    // Identical id both times → the remote collapses the duplicate rather than
    // appending the timeout turn twice.
    expect(posts[0].message.messageId).toBe(`${TOKEN}:t:${REQUEST_ID}`);
    expect(posts[1].message.messageId).toBe(posts[0].message.messageId);
    // Still pending: the second resumeFromInput is a no-op (already un-parked).
    expect((await getAgentTaskByToken(TOKEN))?.status).toBe("pending");
  });

  it("tries an unreachable agent again, then parks the task and tells the thread", async () => {
    // The prompt is expired for good, so this is the one chance to say so.
    const fetchMock = vi.fn(async () => new Response("down", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const row = await setupParkedRow();

    await timeoutAgentTask(row);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((await getAgentTaskByToken(TOKEN))?.status).toBe("awaiting-input");
    expect(notices()).toEqual([
      expect.stringContaining("Couldn't reach *alpha*")
    ]);
  });

  it("leaves the task parked and notifies the thread when the remote does not accept the continuation", async () => {
    const posts: RemotePost[] = [];
    stubRemoteContractViolation(posts);
    const row = await setupParkedRow();

    await timeoutAgentTask(row);

    expect(posts).toHaveLength(1);
    // No Task ack → resumeFromInput is skipped, so the row stays suspended and a
    // later sweep can retry rather than stranding it as un-parked-but-unresumed.
    expect((await getAgentTaskByToken(TOKEN))?.status).toBe("awaiting-input");
    // The user is told the agent couldn't be reached, so a silently-down agent
    // doesn't leave them staring at a prompt that never resolves.
    const notices = adapter.calls.filter((c) => c.method === "notify");
    expect(notices).toHaveLength(1);
    const [ref, text] = notices[0].args as [unknown, string];
    expect(ref).toEqual({ channelId: "C1", replyThreadId: "1700.1" });
    expect(text).toContain("alpha");
    expect(text.toLowerCase()).toContain("unreachable");
  });
});

describe("joinAgentTask (remote)", () => {
  const TOKEN = "tok-join";
  const TASK_ID = "task-1";
  /** The `contextId` the task was started with, which a join must send. */
  const TASK_CONTEXT = "agent=remote%3Aalpha&channel=C1";
  const AGENT = {
    name: "alpha",
    kind: "remote" as const,
    a2aEndpoint: ENDPOINT,
    tenantId: "main"
  };
  const PAYLOAD = {
    eventId: "Ev-join",
    text: "one more thing",
    ref: { channelId: "C1", threadKey: "1700.1", messageId: "1700.2" },
    channelName: "general",
    author: author("U1"),
    metadata: { agentKind: "remote" as const, tenant: "main" }
  };

  beforeEach(async () => {
    await recordVerifiedOrigin("https://gate.test");
    await setAllowedRemoteAgentDomains(["example.com"]);
    await registerAgent({ ...AGENT, notifyOn: "mention" });
    await createAgentTask({
      token: TOKEN,
      taskId: TASK_ID,
      agentName: "alpha",
      channelId: "C1",
      messageId: "1700.1",
      replyThreadId: "1700.1",
      threadKey: "1700.1",
      eventId: "Ev-open",
      startedBy: "U1",
      contextId: TASK_CONTEXT
    });
  });

  it("sends the message onto the open task, leaving its row to the caller", async () => {
    const posts: RemotePost[] = [];
    stubRemote(posts);
    await suspendForInput(TOKEN);

    expect(
      await joinAgentTask(
        AGENT,
        { token: TOKEN, taskId: TASK_ID, contextId: TASK_CONTEXT },
        PAYLOAD
      )
    ).toBe("joined");

    expect(posts).toHaveLength(1);
    const msg = posts[0].message;
    expect(msg.taskId).toBe(TASK_ID);
    expect(msg.referenceTaskIds).toEqual([TASK_ID]);
    // The row's, not one built from the agent's scope now: an agent refuses a
    // message whose contextId is not its task's.
    expect(msg.contextId).toBe(TASK_CONTEXT);
    // The dispatch's own id, so a retried step dedupes at the agent.
    expect(msg.messageId).toBe(await buildDispatchId("Ev-join", AGENT));
    expect(partsText(msg.parts)).toContain("one more thing");
    // Woken before the send and parked again after a refusal, by the workflow
    // sending it (`wakeTask`, `parkTask`), so nothing changes here.
    expect((await getAgentTaskByToken(TOKEN))?.status).toBe("awaiting-input");
    expect(ledgerSignals()).toEqual([]);
  });

  it("is refused, without sending, for a task not accepted yet", async () => {
    const posts: RemotePost[] = [];
    stubRemote(posts);
    expect(
      await joinAgentTask(
        AGENT,
        { token: TOKEN, taskId: null, contextId: TASK_CONTEXT },
        PAYLOAD
      )
    ).toBe("refused");
    expect(posts).toHaveLength(0);
  });

  it("is refused when the agent declines it, leaving the row as it was", async () => {
    const posts: RemotePost[] = [];
    // What core answers a message on a task that has closed.
    stubRemoteRpcError(-32004, posts);
    await suspendForInput(TOKEN);

    expect(
      await joinAgentTask(
        AGENT,
        { token: TOKEN, taskId: TASK_ID, contextId: TASK_CONTEXT },
        PAYLOAD
      )
    ).toBe("refused");
    expect((await getAgentTaskByToken(TOKEN))?.status).toBe("awaiting-input");
    expect(ledgerSignals()).toEqual([]);
  });

  /** A form the task asked, answered: what `resumeAgentTask` sends. */
  async function answerable(requestId: string): Promise<HitlFormRow> {
    await createHitlForm({
      requestId,
      token: TOKEN,
      taskId: TASK_ID,
      contextId: "C1:1700.1",
      agentName: "alpha",
      channelId: "C1",
      replyThreadId: "1700.1",
      request: choiceForm(requestId),
      deadlineAt: Math.floor(Date.now() / 1000) + 3600
    });
    return (await getHitlForm(requestId))!;
  }

  it("sends the answer in the turn it was taken in", async () => {
    const posts: RemotePost[] = [];
    stubRemote(posts);
    await suspendForInput(TOKEN);
    const form = await answerable("req-turn");

    await resumeAgentTask(form, {
      answers: { q1: { optionIds: ["q1.o1"] } },
      answeredBy: "U1",
      turn: ANSWER_TURN
    });
    // Whoever answered, where, and when, as the adapter resolved them: the
    // answer is a turn like any other, and its words cannot spoof a wrapper.
    expect(partsText(posts[0].message.parts)).toMatch(
      /^<turn from="Bea" id="U1" channel="general" at="2026-01-01T00:00:00\.000Z">/
    );
  });

  /** Record the row's status as each send reaches the agent. */
  function statusAtSend(): string[] {
    const seen: string[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        if (request.method === "POST" && request.url.startsWith(ENDPOINT)) {
          seen.push((await getAgentTaskByToken(TOKEN))?.status ?? "none");
        }
        return inner(input, init);
      }
    );
    return seen;
  }

  describe("once the agent's domain is no longer approved", () => {
    // The endpoint was approved when the agent was registered. Every call checks
    // it again, so taking a domain off the list cuts off the agents under it.
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      fetchMock = vi.fn(async () => new Response("reached", { status: 500 }));
      vi.stubGlobal("fetch", fetchMock);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await setAllowedRemoteAgentDomains(["elsewhere.example.net"]);
    });

    afterEach(() => {
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("dispatches nothing to it", async () => {
      await expect(
        dispatchToAgent(AGENT, PAYLOAD, SENT_CONTEXT)
      ).rejects.toBeInstanceOf(InvalidEndpointError);
    });

    it("joins nothing onto its open task", async () => {
      await expect(
        joinAgentTask(
          AGENT,
          { token: TOKEN, taskId: TASK_ID, contextId: TASK_CONTEXT },
          PAYLOAD
        )
      ).rejects.toBeInstanceOf(InvalidEndpointError);
    });

    it("reports a stop it cannot pass on, rather than throwing", async () => {
      expect(await cancelAgentTask(AGENT, TASK_ID, "C1")).toMatchObject({
        kind: "error"
      });
    });

    it("refuses an answer for good, saying why once", async () => {
      await suspendForInput(TOKEN);
      const form = await answerable("req-unapproved");

      expect(
        await resumeAgentTask(form, {
          answers: { q1: { optionIds: ["q1.o1"] } },
          answeredBy: "U1",
          turn: ANSWER_TURN
        })
      ).toBe("refused");
      expect(notices()).toEqual([
        expect.stringContaining("rejected by the security policy")
      ]);
      expect((await getAgentTaskByToken(TOKEN))?.status).toBe("awaiting-input");
    });
  });

  it("wakes a parked task before its answer goes, on a fresh leg of its own", async () => {
    const posts: RemotePost[] = [];
    stubRemote(posts);
    const seen = statusAtSend();
    await suspendForInput(TOKEN);
    const form = await answerable("req-wake");

    expect(
      await resumeAgentTask(form, {
        answers: { q1: { optionIds: ["q1.o1"] } },
        answeredBy: "U1",
        turn: ANSWER_TURN
      })
    ).toBe("resumed");
    expect(seen).toEqual(["pending"]);
    expect(ledgerSignals()).toEqual([["Ev-open", { fresh: TOKEN }]]);
  });

  it("parks it again when its answer is refused", async () => {
    const posts: RemotePost[] = [];
    stubRemoteRpcError(-32004, posts);
    await suspendForInput(TOKEN);
    const form = await answerable("req-refused");

    expect(
      await resumeAgentTask(form, {
        answers: { q1: { optionIds: ["q1.o1"] } },
        answeredBy: "U1",
        turn: ANSWER_TURN
      })
    ).toBe("refused");
    expect((await getAgentTaskByToken(TOKEN))?.status).toBe("awaiting-input");
  });

  it("starts a fresh leg for an answer that lands while the task works", async () => {
    const posts: RemotePost[] = [];
    stubRemote(posts);
    // Asked while working: the row was never parked.
    await createHitlForm({
      requestId: "req-working",
      token: TOKEN,
      taskId: TASK_ID,
      contextId: "C1:1700.1",
      agentName: "alpha",
      channelId: "C1",
      replyThreadId: "1700.1",
      request: choiceForm("req-working"),
      deadlineAt: Math.floor(Date.now() / 1000) + 3600
    });
    const form = await getHitlForm("req-working");

    expect(
      await resumeAgentTask(form!, {
        answers: { q1: { optionIds: ["q1.o1"] } },
        answeredBy: "U1",
        turn: ANSWER_TURN
      })
    ).toBe("resumed");
    expect((await getAgentTaskByToken(TOKEN))?.status).toBe("pending");
    expect(ledgerSignals()).toEqual([["Ev-open", { fresh: TOKEN }]]);
  });
});
