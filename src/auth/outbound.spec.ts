import { describe, it, expect, afterEach, vi } from "vitest";
import { withEnv } from "cloudflare:workers";
import {
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  type JWK
} from "jose";
import { IDENTITY_CLAIM } from "@dynamicagents/g2a-protocol";
import { getPublicJwks, signGateToken } from "./outbound.js";
import { importGatePublicKey } from "../../test/helpers/auth.js";

const AUD = "https://agent.example.com";
/** Which agent at `AUD` the token authorizes — required on every mint. */
const TENANT = "main";
const PUBLIC_URL = "https://gate.test";
const EXPECTED_JKU = `${PUBLIC_URL}/.well-known/jwks.json`;

afterEach(() => {
  vi.useRealTimers();
});

describe("getPublicJwks", () => {
  it("publishes only the public Ed25519 key (no private scalar)", () => {
    const { keys } = getPublicJwks();
    expect(keys).toHaveLength(1);
    const k = keys[0] as JWK & { d?: string };
    expect(k.kty).toBe("OKP");
    expect(k.crv).toBe("Ed25519");
    expect(k.alg).toBe("EdDSA");
    expect(k.use).toBe("sig");
    expect(k.kid).toBeTruthy();
    expect(k.d).toBeUndefined();
    expect(k.x).toBeTruthy();
  });

  it("publishes only the allowlisted public members", () => {
    const { keys } = getPublicJwks();
    expect(Object.keys(keys[0]).sort()).toEqual([
      "alg",
      "crv",
      "kid",
      "kty",
      "use",
      "x"
    ]);
  });

  it("refuses a private key that is not Ed25519, publishing nothing", async () => {
    // An RSA private JWK carries private members beyond `d` (`p`, `q`, `dp`,
    // `dq`, `qi`); a JWKS built by deleting `d` alone would leak them.
    const { privateKey } = await generateKeyPair("RS256", {
      extractable: true
    });
    const rsa = { ...(await exportJWK(privateKey)), kid: "rsa-1" };
    expect(rsa.p).toBeTruthy();

    const publish = () =>
      withEnv({ GATE_JWT_PRIVATE_KEY: JSON.stringify(rsa) }, () =>
        getPublicJwks()
      );
    expect(publish).toThrow(/must be an Ed25519 key/);
  });
});

describe("signGateToken", () => {
  it("round-trips: verifies against the public JWKS with correct claims", async () => {
    const token = await signGateToken({
      audience: AUD,
      issuer: PUBLIC_URL,
      tenant: TENANT,
      identity: {
        key: "custom:7:analytics",
        name: "analytics",
        kind: "remote"
      }
    });

    // The protected header must carry jku pointing at our JWKS (RFC 7515 §4.1.2).
    const header = decodeProtectedHeader(token) as {
      jku?: string;
      kid?: string;
    };
    expect(header.jku).toBe(EXPECTED_JKU);
    expect(header.kid).toBeTruthy();

    const { payload } = await jwtVerify(token, await importGatePublicKey(), {
      issuer: PUBLIC_URL,
      audience: AUD,
      algorithms: ["EdDSA"]
    });
    expect(payload.iss).toBe(PUBLIC_URL);
    expect(payload.aud).toBe(AUD);
    expect(payload.sub).toBe("custom:7:analytics");
    expect(payload.jti).toBeTruthy();
    const identity = payload[IDENTITY_CLAIM] as Record<string, unknown>;
    expect(identity).toMatchObject({
      key: "custom:7:analytics",
      name: "analytics",
      kind: "remote"
    });
  });

  it("carries gate-agent identity only, not user auth fields", async () => {
    const token = await signGateToken({
      audience: AUD,
      issuer: PUBLIC_URL,
      tenant: TENANT,
      identity: {
        key: "custom:0:shared-endpoint",
        name: "shared-endpoint",
        kind: "remote"
      }
    });
    const { payload } = await jwtVerify(token, await importGatePublicKey(), {
      issuer: PUBLIC_URL,
      audience: AUD,
      algorithms: ["EdDSA"]
    });
    const identity = payload[IDENTITY_CLAIM] as Record<string, unknown>;
    expect(identity).not.toHaveProperty("slackUserId");
    expect(identity).not.toHaveProperty("displayName");
    // The whole claim, not a subset: the person on the other end travels
    // unverified in the turn text, and nothing about how this gate is
    // organized internally travels at all.
    expect(Object.keys(identity).sort()).toEqual(["key", "kind", "name"]);
  });

  it("rejects an expired token", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
    const token = await signGateToken({
      audience: AUD,
      issuer: PUBLIC_URL,
      tenant: TENANT,
      identity: {
        key: "custom:0:demo",
        name: "demo",
        kind: "remote"
      }
    });
    // Advance past the 120s TTL.
    vi.setSystemTime(new Date("2025-01-01T00:05:00Z"));
    await expect(
      jwtVerify(token, await importGatePublicKey(), {
        issuer: PUBLIC_URL,
        audience: AUD,
        algorithms: ["EdDSA"]
      })
    ).rejects.toThrow();
  });
});
