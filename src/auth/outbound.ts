import { SignJWT, importJWK, type JWK } from "jose";
import {
  A2A_JWS_ALG,
  gateTokenClaims,
  jwksUrl,
  type RemoteIdentity
} from "@dynamicagents/g2a-protocol";
import { gateEnv } from "../worker/env.js";

/**
 * Gate outbound identity for remote (custom) A2A agents.
 *
 * Zero-trust, no shared secrets: the gate holds an Ed25519 private key and
 * publishes only the matching *public* JWKS (see `getPublicJwks` +
 * `/.well-known/jwks.json`). When dispatching to a remote agent it mints a
 * short-lived signed JWT; the remote verifies it against the public JWKS. This
 * proves "this request really came from the gate" (the remote authenticates
 * the caller, A2A spec §7.4) and carries the calling gate-agent instance in
 * tamper-proof claims — so endpoint sharing never aliases two logical agents.
 *
 * Algorithm is **EdDSA (Ed25519)**. The private key is a JWK stored in the
 * `GATEKEEPER_JWT_PRIVATE_KEY` secret; its `kid` identifies the key for rotation.
 * That secret keeps its older spelling on purpose: Cloudflare secrets are
 * write-only, so renaming the binding would mean minting a new key and rotating
 * the gate's signing identity (see `GateEnv`).
 */

/**
 * The claim names and the algorithm, re-exported from the protocol package — the
 * one artifact both sides can share, because **the gate must never import
 * `@dynamicagents/agents-core`**. Owning them in one place is also what makes a
 * namespace move a single deliberate edit rather than two copies kept in step
 * by a comment.
 */
export { IDENTITY_CLAIM, TENANT_CLAIM } from "@dynamicagents/g2a-protocol";

/** Token lifetime — short, since each dispatch mints a fresh one. */
const TOKEN_TTL_SECONDS = 120;

/**
 * Stable identity of the logical gate-agent instance making a remote call.
 * Derived from the registered agent row, not from the endpoint URL, so two
 * distinct agents can safely share one remote service.
 *
 * The **minted** half of the protocol package's pair — every field required,
 * because an issuer knows all of them, while the remote parses the same claim
 * with every field optional. That asymmetry is asserted at the type level there.
 */
export type { RemoteIdentity };

interface SignGateTokenArgs {
  /**
   * Intended recipient — the remote agent's **exact endpoint**, not its origin.
   * See `audienceFor` in {@link file://../a2a/endpoint.ts}.
   */
  audience: string;
  /**
   * This gate's public origin — stored in D1 by the fetch isolate on first
   * request and passed in here so Workflow context (no `Request`) can sign correctly.
   */
  issuer: string;
  /** Stable gate-agent identity embedded under {@link IDENTITY_CLAIM}. */
  identity: RemoteIdentity;
  /**
   * Which agent at `audience` this token authorizes, under {@link TENANT_CLAIM}.
   *
   * Load-bearing rather than informational. A host serves several agents over
   * one endpoint, so they share an `aud` and the audience cannot tell them
   * apart — this claim is the only thing that can. The remote compares it
   * against the tenant the request body addressed and refuses a mismatch, which
   * is what stops a token minted for one agent being replayed against a sibling
   * by editing a field in the body.
   */
  tenant: string;
}

/**
 * The configured private JWK, narrowed to what this module signs with: an
 * Ed25519 OKP key with its private scalar and a `kid`.
 */
type GatePrivateJwk = JWK & {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  d: string;
  kid: string;
};

/**
 * Parse + validate the configured private JWK (throws if misconfigured).
 *
 * The key type is asserted, not assumed: the public half is built from an
 * allowlist of Ed25519 members (see {@link getPublicJwks}), so a key of any
 * other type would publish a JWKS missing its public material, or, built by
 * deletion instead, one still carrying private members (an RSA key's `p`,
 * `q`, `dp`, ...). Refusing it here is what makes either impossible.
 */
function privateJwk(): GatePrivateJwk {
  const raw = gateEnv().GATEKEEPER_JWT_PRIVATE_KEY;
  if (!raw) {
    throw new Error("GATEKEEPER_JWT_PRIVATE_KEY is not configured");
  }
  let jwk: JWK;
  try {
    jwk = JSON.parse(raw) as JWK;
  } catch {
    throw new Error("GATEKEEPER_JWT_PRIVATE_KEY is not valid JSON");
  }
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") {
    throw new Error(
      "GATEKEEPER_JWT_PRIVATE_KEY must be an Ed25519 key (kty OKP, crv Ed25519)"
    );
  }
  if (!jwk.kid) {
    throw new Error("GATEKEEPER_JWT_PRIVATE_KEY must include a `kid`");
  }
  if (!jwk.x) {
    throw new Error(
      "GATEKEEPER_JWT_PRIVATE_KEY must include its public point (missing `x`)"
    );
  }
  if (!jwk.d) {
    throw new Error(
      "GATEKEEPER_JWT_PRIVATE_KEY must be a private key (missing `d`)"
    );
  }
  return jwk as GatePrivateJwk;
}

/**
 * Mint a short-lived gate identity JWT for one remote dispatch. Signed with
 * EdDSA; carries `iss`/`aud`/`sub`/`iat`/`exp`/`jti` plus the gate-agent
 * identity and tenant claims. The remote agent verifies it against the
 * gate's public JWKS.
 */
export async function signGateToken(args: SignGateTokenArgs): Promise<string> {
  const jwk = privateJwk();
  const { issuer } = args;
  const key = await importJWK(jwk, A2A_JWS_ALG);

  // A tokenless tenant would be verified by the remote as "authorizes no
  // tenant" and refused on every request, so fail here where the cause is
  // visible instead of at the far end of an HTTP hop.
  if (!args.tenant) {
    throw new Error(
      `refusing to sign a gate token with no tenant for '${args.audience}'`
    );
  }

  return (
    // The claim keys are spelled by the package that owns them rather than
    // here, so the shape the remote parses and the shape this builds cannot
    // drift apart field by field.
    new SignJWT(gateTokenClaims(args.identity, args.tenant))
      // jku (RFC 7515 §4.1.2): the URL of our public JWKS, embedded in the token so
      // remote agents can locate the verification key without separate configuration.
      .setProtectedHeader({
        alg: A2A_JWS_ALG,
        kid: jwk.kid,
        typ: "JWT",
        jku: jwksUrl(issuer)
      })
      .setIssuer(issuer)
      .setSubject(args.identity.key)
      .setAudience(args.audience)
      .setIssuedAt()
      .setExpirationTime(`${TOKEN_TTL_SECONDS}s`)
      .setJti(crypto.randomUUID())
      .sign(key)
  );
}

/**
 * The gate's public JWKS, the only key material ever exposed. Served at
 * `/.well-known/jwks.json` for remote agents to fetch and cache.
 *
 * Built from an allowlist of public members rather than by deleting the
 * private ones: whatever else the configured JWK carries never reaches the
 * published document.
 */
export function getPublicJwks(): { keys: JWK[] } {
  const { kty, crv, x, kid } = privateJwk();
  return { keys: [{ kty, crv, x, kid, use: "sig", alg: A2A_JWS_ALG }] };
}
