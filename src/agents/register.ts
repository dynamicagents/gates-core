import {
  verifyRemoteAgentEndpoint,
  type CardSigningPin,
  type VerifiedAgentCard
} from "../a2a/card-verify.js";
import {
  approvableDomain,
  hostOf,
  InvalidEndpointError
} from "../a2a/endpoint.js";
import { AgentCardVerificationError } from "../a2a/fetch-json.js";
import { signGateToken } from "../auth/outbound.js";
import { requireIssuer } from "../dispatch/dispatch.js";
import { getAllowedRemoteAgentDomains } from "../storage/configs.js";
import { registry } from "../storage/stub.js";

/**
 * Verify the agent `tenantId` at `url` before it is registered or re-pointed,
 * and return the endpoint, key and name to store.
 *
 * It refuses this gate's own host. The built-ins live there, and one registered
 * as a remote agent would take the admin's tools to a channel that is not the
 * admin channel.
 *
 * With `pinned`, the key an agent was registered with, it also refuses a card
 * signed by any other: that is what keeps trust with the key first seen. Leave
 * it out only when a person has asked for the key to change.
 */
export async function verifyAgent(
  url: string,
  tenantId: string,
  pinned?: CardSigningPin
): Promise<VerifiedAgentCard> {
  const issuer = await requireIssuer();
  if (hostOf(url) === hostOf(issuer)) {
    throw new InvalidEndpointError(
      "that is this gate's own address, and its built-in agents cannot be registered as remote ones"
    );
  }
  const verified = await verifyRemoteAgentEndpoint({
    url,
    tenantId,
    allowedDomains: await getAllowedRemoteAgentDomains(),
    // There is no agent row yet, so the card is read as the admin, under a key
    // that is deliberately not the admin's own: no built-in answers to it.
    authToken: (audience, tenant) =>
      signGateToken({
        audience,
        issuer,
        tenant,
        identity: { key: "admin:registration", name: "admin", kind: "admin" }
      })
  });
  const { cardSigningJku, cardSigningKid } = verified.pin;
  if (
    pinned &&
    (cardSigningJku !== pinned.cardSigningJku ||
      cardSigningKid !== pinned.cardSigningKid)
  ) {
    throw new AgentCardVerificationError(
      "the card is signed by a different key than the one pinned at registration"
    );
  }
  return verified;
}

/**
 * Approve a domain, and every host under it, for remote agents. Takes a domain
 * or a URL on it, and returns the approved list. Throws
 * {@link InvalidEndpointError} for one that is internal.
 *
 * It does not know who else can deploy under a domain, so whoever approves one
 * has to. On a hosting platform, approve the account's own subdomain
 * (`myorg.workers.dev`), never the platform's (`workers.dev`): that would approve
 * every customer it has.
 */
export async function approveAgentDomain(raw: string): Promise<string[]> {
  return registry().approveAgentDomain(approvableDomain(raw));
}

/**
 * Withdraw a domain and return the approved list. Its agents can neither be
 * sent to nor call back, from the next call on. Never refuses: whatever is on
 * the list can be taken off it.
 */
export async function withdrawAgentDomain(raw: string): Promise<string[]> {
  return registry().withdrawAgentDomain(hostOf(raw));
}
