import { describe, it, expect, afterEach, vi } from "vitest";
import { resolveSigningKey } from "../a2a/signing-keys.js";
import { verifyAgentCallbackToken } from "./inbound.js";
import { makeKey, stubJwks, signJwt } from "../../test/helpers/auth.js";

const JKU = "https://agent.example.com/.well-known/jwks.json";
const KID = "cb1";
const AUD = "https://gw.example.com/a2a/notifications";
const SUB = "custom:0:remote";
const DOMAINS = ["agent.example.com"];

const verify = (token: string) =>
  verifyAgentCallbackToken(
    token,
    { jku: JKU, kid: KID, key: () => resolveSigningKey(JKU, KID, DOMAINS) },
    AUD
  );

afterEach(() => vi.unstubAllGlobals());

describe("verifyAgentCallbackToken", () => {
  it("accepts a token signed by the pinned key with the right audience", async () => {
    const key = await makeKey(KID);
    stubJwks(JKU, [key.publicJwk]);
    const token = await signJwt(key, { jku: JKU, sub: SUB, aud: AUD });

    const payload = await verify(token);
    expect(payload.aud).toBe(AUD);
    expect(payload.sub).toBe(SUB);
  });

  it("rejects a token whose audience is not our webhook", async () => {
    const key = await makeKey(KID);
    stubJwks(JKU, [key.publicJwk]);
    const token = await signJwt(key, {
      jku: JKU,
      sub: SUB,
      aud: "https://evil.example.com/hook"
    });

    await expect(verify(token)).rejects.toThrow(/"aud"/);
  });

  it("rejects a token whose header key does not match the pin (kid)", async () => {
    const key = await makeKey("other-kid");
    stubJwks(JKU, [key.publicJwk]);
    const token = await signJwt(key, { jku: JKU, sub: SUB, aud: AUD });

    await expect(verify(token)).rejects.toThrow(/pinned signing key/);
  });

  it("rejects a token signed by a different key than the pinned JWKS serves", async () => {
    const pinnedKey = await makeKey(KID);
    const attackerKey = await makeKey(KID); // same kid, different key material
    stubJwks(JKU, [pinnedKey.publicJwk]); // JWKS serves the real key
    const token = await signJwt(attackerKey, { jku: JKU, sub: SUB, aud: AUD }); // signed by attacker

    await expect(verify(token)).rejects.toThrow(/signature/);
  });

  it("rejects a stale token (iat too old)", async () => {
    const key = await makeKey(KID);
    stubJwks(JKU, [key.publicJwk]);
    // Issued an hour ago but still 'unexpired' — maxTokenAge must reject it.
    const token = await signJwt(key, {
      jku: JKU,
      sub: SUB,
      aud: AUD,
      iatOffsetSec: -3600,
      expiresIn: "3h"
    });

    await expect(verify(token)).rejects.toThrow(/"iat"/);
  });
});
