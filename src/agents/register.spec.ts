import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCard } from "@a2a-js/sdk";
import { decodeJwt } from "jose";
import { buildAgentCard } from "../../test/helpers/card.js";
import {
  InvalidEndpointError,
  validateRemoteEndpoint
} from "../a2a/endpoint.js";
import { AgentCardVerificationError } from "../a2a/fetch-json.js";
import { IDENTITY_CLAIM } from "@dynamicagents/g2a-protocol";
import {
  getAllowedRemoteAgentDomains,
  setAllowedRemoteAgentDomains
} from "../storage/configs.js";
import { TEST_GATE_OPTIONS, useStorageReset } from "../testing/index.js";
import { installTestAdapter } from "../../test/helpers/adapter.js";
import { makeKey, signCard, type TestKey } from "../../test/helpers/auth.js";
import {
  approveAgentDomain,
  verifyAgent,
  withdrawAgentDomain
} from "./register.js";

useStorageReset();
beforeEach(() => {
  // On an approved domain, as a gate and the agents beside it can be.
  installTestAdapter(
    {},
    { ...TEST_GATE_OPTIONS, publicOrigin: "https://gate.example.com" }
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("verifyAgent", () => {
  const ENDPOINT = "https://agent.example.com/a2a";
  const JKU = "https://agent.example.com/.well-known/jwks.json";
  const PIN = { cardSigningJku: JKU, cardSigningKid: "k1" };

  /** An agent host: its key set, its own card, and the card of `generic`. */
  function serveAgent(key: TestKey, tokens: string[] = []): void {
    const card = (tenant: string): Promise<AgentCard> =>
      signCard(
        buildAgentCard({
          name: "Generic Agent",
          description: "test agent",
          url: ENDPOINT,
          tenant
        }),
        key,
        JKU
      );
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === JKU) return Response.json({ keys: [key.publicJwk] });
      if (init?.method !== "POST") return Response.json(await card(""));
      const auth = new Headers(init.headers).get("authorization") ?? "";
      tokens.push(auth.replace("Bearer ", ""));
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: await card("generic")
      });
    });
  }

  beforeEach(async () => {
    await approveAgentDomain("example.com");
  });

  it("returns what to store, reading the card as no agent the gate hosts", async () => {
    const tokens: string[] = [];
    serveAgent(await makeKey("k1"), tokens);

    expect(await verifyAgent(ENDPOINT, "generic")).toEqual({
      pin: PIN,
      displayName: "Generic Agent",
      endpoint: ENDPOINT
    });

    const claims = decodeJwt(tokens[0]);
    expect(claims.iss).toBe("https://gate.example.com");
    expect(claims.aud).toBe(ENDPOINT);
    expect(claims[IDENTITY_CLAIM]).toMatchObject({ key: "admin:registration" });
  });

  // All on an approved domain, and all answered by this gate.
  it.each([
    "https://gate.example.com/a2a",
    "https://GATE.example.com./a2a",
    "https://gate.example.com:8443/a2a"
  ])("refuses the gate's own host, as %s", async (url) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(verifyAgent(url, "admin")).rejects.toThrow(/own address/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("holds an agent to the key it was registered with", async () => {
    serveAgent(await makeKey("k1"));
    await expect(verifyAgent(ENDPOINT, "generic", PIN)).resolves.toMatchObject({
      pin: PIN
    });
    await expect(
      verifyAgent(ENDPOINT, "generic", { ...PIN, cardSigningKid: "k0" })
    ).rejects.toThrow(AgentCardVerificationError);
  });
});

describe("the approved domains", () => {
  it("stores one spelling of a domain", async () => {
    expect(
      await approveAgentDomain("https://Agents.Example.com.:8443/x")
    ).toEqual(["agents.example.com"]);
    expect(await approveAgentDomain("agents.example.com")).toHaveLength(1);
    expect(await withdrawAgentDomain("agents.example.com.")).toEqual([]);
  });

  it("keeps both of two changes made at once", async () => {
    await Promise.all(
      ["a.example.com", "b.example.com"].map(approveAgentDomain)
    );
    expect((await getAllowedRemoteAgentDomains()).sort()).toEqual([
      "a.example.com",
      "b.example.com"
    ]);
  });

  it.each([
    "workers.dev",
    "workers.dev.",
    "onrender.com",
    "up.railway.app",
    "localhost.",
    "foo.internal.",
    "10.0.0.5",
    "[::1]",
    "intranet",
    "*.example.com",
    "not a domain",
    ""
  ])("does not approve %j", async (domain) => {
    await expect(approveAgentDomain(domain)).rejects.toThrow(
      InvalidEndpointError
    );
    expect(await getAllowedRemoteAgentDomains()).toEqual([]);
  });

  it.each(["workers.dev.", "WORKERS.dev", "intranet", "not a domain"])(
    "takes %j off a list that holds it",
    async (domain) => {
      await setAllowedRemoteAgentDomains([domain, "example.com"]);
      expect(await withdrawAgentDomain(domain)).toEqual(["example.com"]);
    }
  );

  it.each([
    ["https://evil.workers.dev/a2a", "workers.dev"],
    ["https://evil.workers.dev./a2a", "workers.dev."],
    ["https://localhost./a2a", "localhost."],
    ["https://foo.internal./a2a", "foo.internal."]
  ])("refuses %s even when %s is on the list", (url, domain) => {
    expect(() => validateRemoteEndpoint(url, [domain])).toThrow(
      InvalidEndpointError
    );
  });
});
