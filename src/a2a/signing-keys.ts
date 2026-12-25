import { A2A_JWS_ALG } from "@dynamicagents/g2a-protocol";
import { createRemoteJWKSet, customFetch, type CryptoKey } from "jose";
import { validateRemoteEndpoint } from "./endpoint.js";
import { fetchJson } from "./fetch-json.js";

/** How long a key set is reused, and so how long a withdrawn key may still verify. */
const KEYS_FRESH_MS = 5 * 60_000;

/**
 * How many key sets an isolate holds. An approved host chooses the path of its
 * `jku`, so the URLs are not bounded by the registered agents. Emptying the
 * cache costs a fetch each.
 */
const MAX_KEY_SETS = 64;

/** One `jose` key set per `jku`, for the isolate's lifetime. */
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/** Forget every key set. For specs, whose cases share an isolate. */
export function clearJwksCache(): void {
  keySets.clear();
}

/**
 * The Ed25519 public key a JWS names by `jku` and `kid`.
 *
 * The domain policy runs on every call, before the cache is read: a domain
 * whose approval was withdrawn stops verifying at once. `jose` keeps the set
 * for {@link KEYS_FRESH_MS}, fetches it again at once for a `kid` it does not
 * hold (`cooldownDuration: 0`), so a rotated key works immediately. It refuses a
 * key of any other type, one whose own `alg` is not {@link A2A_JWS_ALG}, and a
 * `kid` the set holds twice.
 */
export async function resolveSigningKey(
  jku: string,
  kid: string,
  allowedDomains: string[]
): Promise<CryptoKey> {
  validateRemoteEndpoint(jku, allowedDomains);
  let keys = keySets.get(jku);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(jku), {
      cacheMaxAge: KEYS_FRESH_MS,
      cooldownDuration: 0,
      [customFetch]: async (url, init) =>
        Response.json(await fetchJson(url, init as RequestInit))
    });
    if (keySets.size >= MAX_KEY_SETS) keySets.clear();
    keySets.set(jku, keys);
  }
  return keys({ alg: A2A_JWS_ALG, kid });
}
