import { A2A_JWS_ALG } from "@dynamicagents/g2a-protocol";
import { jwtVerify, type CryptoKey, type JWK, type JWTPayload } from "jose";

/** The one key an agent's callbacks may be signed with, pinned at registration. */
export interface PinnedKey {
  jku: string;
  kid: string;
  /** The key itself, read only once a token has named it. */
  key(): Promise<CryptoKey | JWK>;
}

/**
 * Verify the token an agent signs its push callback with (A2A §13.2), and
 * throw whatever is wrong with it.
 *
 * `pin` is the Trust-On-First-Use anchor: a token whose header names any other
 * key is refused before a key is fetched, however well it is signed. `audience`
 * is this gate's callback URL, and the token must be a few minutes old at most.
 *
 * This says who is calling. That one reply is delivered once is the ledger's,
 * which completes a task's row once.
 */
export async function verifyAgentCallbackToken(
  token: string,
  pin: PinnedKey,
  audience: string
): Promise<JWTPayload> {
  const { payload } = await jwtVerify(
    token,
    ({ jku, kid }) => {
      if (jku !== pin.jku || kid !== pin.kid) {
        throw new Error("it does not name the agent's pinned signing key");
      }
      return pin.key();
    },
    {
      algorithms: [A2A_JWS_ALG],
      audience,
      clockTolerance: 60,
      maxTokenAge: "10 minutes"
    }
  );
  return payload;
}
