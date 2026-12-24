/** Thrown when a card or a key set cannot be fetched, or does not verify. */
export class AgentCardVerificationError extends Error {
  override name = "AgentCardVerificationError";
}

const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 256 * 1024;

/**
 * Fetch JSON from a URL the endpoint policy has approved, and hold no
 * more than {@link MAX_BODY_BYTES} of it.
 *
 * - A redirect is refused, not followed: the policy checked this URL, and the
 *   one a redirect names has been checked by nobody.
 * - The body is counted as it streams. `res.text()` would have allocated all of
 *   it before anything could measure it.
 * - The timeout covers the body too, so a sender that trickles bytes is cut.
 */
export async function fetchJson(
  url: string,
  init: RequestInit = {}
): Promise<unknown> {
  try {
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) {
        throw new Error(`exceeds the ${MAX_BODY_BYTES}-byte limit`);
      }
      text += decoder.decode(chunk, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (err) {
    throw new AgentCardVerificationError(
      `failed to fetch ${url}: ${(err as Error).message}`
    );
  }
}
