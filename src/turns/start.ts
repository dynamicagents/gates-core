/**
 * The pauses before a failed create's second and third attempts. For a message,
 * the whole ladder runs in the platform event's `ctx.waitUntil`, which the
 * runtime cancels 30 seconds after the ack, and the notice for a create that
 * never took has to fit in after it.
 */
const CREATE_RETRY_DELAYS_MS = [1_000, 3_000] as const;

/** What a Workflow takes as an instance id, which is up to 100 characters. */
const INSTANCE_ID = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$/;

/**
 * An event's id as an instance id: itself where the platform's ids are legal
 * ones, as Slack's are, and its hash where they are not.
 */
async function instanceIdFor(eventId: string): Promise<string> {
  if (INSTANCE_ID.test(eventId)) return eventId;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(eventId)
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Start the one Workflow instance an event has, so a redelivery starts none.
 * Whoever calls has been acked, or is never called again for it, so a create
 * that fails is retried here. Returns whether this call created the instance or
 * found it there, and `null` when the event has none.
 */
export async function startWorkflow<Params>(
  workflow: Workflow<Params>,
  eventId: string,
  params: Params
): Promise<"created" | "existing" | null> {
  const id = await instanceIdFor(eventId);
  for (let attempt = 1; ; attempt++) {
    try {
      await workflow.create({ id, params });
      return "created";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/already exists/i.test(message)) {
        console.log("[gate] already has its workflow instance", { eventId });
        // Found on a retry, it is this call's own, whose answer was lost.
        return attempt === 1 ? "existing" : "created";
      }
      const delay: number | undefined = CREATE_RETRY_DELAYS_MS[attempt - 1];
      console.error("[gate] failed to create workflow instance", {
        eventId,
        attempt,
        lastAttempt: delay === undefined,
        err: message
      });
      if (delay === undefined) return null;
      await scheduler.wait(delay);
    }
  }
}
