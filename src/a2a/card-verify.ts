import {
  A2A_PROTOCOL_VERSION,
  A2A_VERSION_HEADER,
  AGENT_CARD_PATH,
  AgentCard,
  verifyAgentCardSignature as createCardVerifier
} from "@a2a-js/sdk";
import { A2A_JWS_ALG, audienceFor } from "@dynamicagents/g2a-protocol";
import { decodeProtectedHeader } from "jose";
import { selectJsonRpcInterface, validateRemoteEndpoint } from "./endpoint.js";
import { AgentCardVerificationError, fetchJson } from "./fetch-json.js";
import { resolveSigningKey } from "./signing-keys.js";

/**
 * "A knows B is really B" — verify a remote agent's **signed AgentCard**
 * (A2A spec §8.4, RFC 7515) before trusting its endpoint.
 *
 * Combined with TLS + a pinned HTTPS endpoint, a valid card signature proves the
 * card was issued by whoever controls the provider's signing key. The verified
 * key identity (`kid` + `jku`) is pinned in the registry at registration
 * (Trust-On-First-Use), so a later substitution by a different signer is
 * rejected.
 *
 * Signing contract: A2A v1.0 standardized this, so the canonicalization and JWS
 * verification are the SDK's (`canonicalizeAgentCard` / `verifyAgentCardSignature`)
 * rather than a gate-local scheme — a detached-payload flattened JWS over the
 * **JCS (RFC 8785)** canonicalization of the card's protobuf-JSON encoding with
 * `signatures` removed, and a protected header carrying `alg`, `kid` and `typ`.
 * What stays gate-specific is the trust policy layered on top: only `EdDSA`
 * signatures count, the `jku` is fetched through the SSRF allowlist, and the key
 * must be an Ed25519 OKP JWK.
 */

/** The pinned signing identity persisted with a custom agent row. */
export interface CardSigningPin {
  cardSigningJku: string;
  cardSigningKid: string;
}

/** Full result of verifying a remote agent endpoint — pin + card-derived metadata. */
export interface VerifiedAgentCard {
  pin: CardSigningPin;
  /** Display name sourced from `AgentCard.name`. */
  displayName: string;
  /**
   * The JSONRPC endpoint the card advertises — resolved, not guessed. Stored on
   * the agent row and used verbatim for both the POST target and the `aud`.
   */
  endpoint: string;
}

/**
 * Decode a card through the SDK's generated codec: the wire form is
 * protobuf-JSON, so this is what normalizes enum names, oneof shapes and
 * omitted defaults into the typed card.
 */
function parseCard(raw: unknown, from: string): AgentCard {
  let why = "it has no name";
  try {
    const card = AgentCard.fromJSON(raw);
    if (card.name) return card;
  } catch (err) {
    why = (err as Error).message;
  }
  throw new AgentCardVerificationError(
    `invalid AgentCard from ${from}: ${why}`
  );
}

/** The stub card at the well-known path, which describes the origin. */
async function fetchStubCard(origin: string): Promise<AgentCard> {
  const url = new URL(AGENT_CARD_PATH, origin).toString();
  return parseCard(
    await fetchJson(url, { headers: { accept: "application/json" } }),
    url
  );
}

/**
 * One tenant's card, through `GetExtendedAgentCard` (A2A §3.1.11).
 *
 * The well-known path serves a **stub** describing the origin, because that URI
 * is per-authority (RFC 8615) and a host may serve many agents. A tenant's own
 * card is only reachable here, and the call is authenticated: the agent
 * verifies our gate JWT before answering, so the token has to name the tenant
 * being asked about.
 */
async function fetchTenantCard(
  endpoint: string,
  tenant: string,
  authToken: string
): Promise<AgentCard> {
  const body = (await fetchJson(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${authToken}`,
      [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "GetExtendedAgentCard",
      params: { tenant }
    })
  })) as { result?: unknown; error?: { message?: string } } | null;
  // JSON-RPC transports errors at HTTP 200, so an unknown tenant or a refused
  // token arrives here.
  if (body?.error) {
    throw new AgentCardVerificationError(
      `agent refused the extended card request for tenant '${tenant}': ` +
        `${body.error.message ?? "unknown error"}`
    );
  }
  return parseCard(body?.result, `tenant '${tenant}'`);
}

function algOf(signature: object): string | undefined {
  try {
    return decodeProtectedHeader(signature).alg;
  } catch {
    return undefined;
  }
}

/**
 * Verify a card's signature and return the signing identity to pin. Throws
 * {@link AgentCardVerificationError} if no EdDSA signature on it verifies.
 */
export async function verifyAgentCardSignature(
  card: AgentCard,
  allowedDomains: string[]
): Promise<CardSigningPin> {
  // The SDK verifier accepts whatever `alg` the protected header names, so the
  // algorithm restriction is enforced by only ever handing it EdDSA entries.
  const signatures = card.signatures.filter((s) => algOf(s) === A2A_JWS_ALG);
  // The verifier returns on the first signature that validates, so the last
  // identity its key lookup resolved is the one that verified.
  let pin: CardSigningPin | undefined;
  const verify = createCardVerifier(async (kid, jku) => {
    if (!jku) throw new Error("protected header missing jku");
    const key = await resolveSigningKey(jku, kid, allowedDomains);
    pin = { cardSigningJku: jku, cardSigningKid: kid };
    return key;
  });
  try {
    await verify({ ...card, signatures });
  } catch (err) {
    throw new AgentCardVerificationError(
      `AgentCard has no valid ${A2A_JWS_ALG} signature: ${(err as Error).message}`
    );
  }
  return pin!;
}

export interface VerifyRemoteAgentArgs {
  /**
   * Any URL on the agent's host. Only its **origin** is used: the card lives at
   * a well-known URI, which RFC 8615 defines per-authority, and the card is what
   * names the real endpoint. So an admin can paste an origin, an endpoint or a
   * card URL and all three work.
   */
  url: string;
  /** Which agent at that host is being registered. */
  tenantId: string;
  allowedDomains: string[];
  /**
   * Mint the gate JWT authorizing the extended-card call. Injected rather
   * than imported so these handlers stay offline-testable, the same seam
   * `AdminToolDeps.verifyEndpoint` uses.
   */
  authToken: (audience: string, tenant: string) => Promise<string>;
}

/**
 * One-shot verifier used at agent registration.
 *
 * Two cards, one key:
 *
 *  1. The **stub** at the well-known path establishes who this origin is, and
 *     its signature resolves the `jku`/`kid` pinned Trust-On-First-Use. It also
 *     names the real endpoint, which is why nothing here assumes a path.
 *  2. The **tenant's** card, fetched through `GetExtendedAgentCard`, is what
 *     the agent row is actually about — its `displayName` comes from here.
 *
 * The second is verified against the *same* pin: one origin, one signing key,
 * so a tenant card signed by anything else is a different provider answering.
 *
 * Its declared tenant is checked too. Without that a typo'd tenant id would
 * register cleanly — the stub verifies no matter which tenant was asked for —
 * and only surface as a 401 on the first real dispatch, long after the admin
 * who could fix it has moved on.
 *
 * The resolved endpoint is returned to be stored, and is the single value
 * dispatch POSTs to and derives its `aud` from. Resolving it here rather than
 * per-send is what stops the two from drifting: the audience is only correct if
 * it names the URL the request actually goes to.
 */
export async function verifyRemoteAgentEndpoint(
  args: VerifyRemoteAgentArgs
): Promise<VerifiedAgentCard> {
  const { tenantId, allowedDomains } = args;
  const { origin } = validateRemoteEndpoint(args.url, allowedDomains);

  const stub = await fetchStubCard(origin);
  const pin = await verifyAgentCardSignature(stub, allowedDomains);

  // Where the agent says to call it, rather than where an admin guessed.
  const endpoint = selectJsonRpcInterface(stub).url;

  // The card decides where we POST, so it must not be able to point us at a
  // host it never authenticated: this origin's key was pinned, and the
  // signature says nothing about another. The same origin has also passed the
  // endpoint policy, which reads nothing but a URL's scheme and host.
  if (new URL(endpoint).origin !== origin) {
    throw new AgentCardVerificationError(
      `agent card at ${origin} advertises its endpoint on a different ` +
        `origin (${endpoint}); one origin serves one signing identity`
    );
  }

  const token = await args.authToken(audienceFor(endpoint), tenantId);
  const card = await fetchTenantCard(endpoint, tenantId, token);

  const tenantPin = await verifyAgentCardSignature(card, allowedDomains);
  if (
    tenantPin.cardSigningJku !== pin.cardSigningJku ||
    tenantPin.cardSigningKid !== pin.cardSigningKid
  ) {
    throw new AgentCardVerificationError(
      `the card for tenant '${tenantId}' is signed by a different key than the ` +
        `origin's own card — one origin serves one signing identity`
    );
  }

  const declared = selectJsonRpcInterface(card).tenant ?? "";
  if (declared !== tenantId) {
    throw new AgentCardVerificationError(
      `the agent returned a card declaring tenant '${declared || "<none>"}' ` +
        `for a request naming '${tenantId}'`
    );
  }

  return { pin, displayName: card.name, endpoint };
}
