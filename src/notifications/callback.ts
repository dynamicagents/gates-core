import { NOTIFICATION_TOKEN_HEADER } from "@dynamicagents/g2a-protocol";
import { resolveSigningKey } from "../a2a/signing-keys.js";
import { readSnapshot } from "../a2a/snapshot.js";
import { verifyAgentCallbackToken, type PinnedKey } from "../auth/inbound.js";
import {
  getAgentTaskByToken,
  isTerminalTaskStatus,
  recordAgentTaskError,
  type AgentTaskRow
} from "../storage/agent-tasks.js";
import { getAgent, type AgentRow } from "../storage/agents.js";
import { getAllowedRemoteAgentDomains } from "../storage/configs.js";
import { gateEnv } from "../worker/env.js";
import { gateBuiltins, gateOptions } from "../worker/install.js";
import { deliverTask, TaskDeliveryValidationError } from "./deliver.js";
import { NOTIFICATIONS_PATH } from "./path.js";

/**
 * Refuse a callback, and keep why on its task: a task that runs out its
 * deadline says what the gate last refused.
 */
async function refuse(
  row: AgentTaskRow,
  status: 400 | 401,
  reason: string
): Promise<Response> {
  console.warn("[notifications] callback refused", {
    agent: row.agentName,
    taskId: row.taskId,
    reason
  });
  try {
    await recordAgentTaskError(row.token, reason);
  } catch (err) {
    console.error("[notifications] failed to record a refused callback", {
      err: err instanceof Error ? err.message : String(err)
    });
  }
  return new Response(
    status === 401 ? "callback not verified" : "invalid task notification",
    { status }
  );
}

/**
 * The key an agent's callbacks must be signed with, or null when the gate holds
 * none for it. A remote agent's was pinned at registration. A declared
 * built-in uses the deployment's own key. The row's kind selects the path.
 */
async function pinnedKeyOf(
  agent: AgentRow,
  origin: string
): Promise<PinnedKey | null> {
  if (agent.kind === "local") {
    const builtins = gateBuiltins();
    if (!builtins.agents.some(({ name }) => name === agent.tenantId))
      return null;
    const own = builtins.callbackKey(gateEnv(), origin);
    return { ...own, key: async () => own.jwk };
  }
  const { cardSigningJku: jku, cardSigningKid: kid } = agent;
  if (!jku || !kid) return null;
  const allowedDomains = await getAllowedRemoteAgentDomains();
  return { jku, kid, key: () => resolveSigningKey(jku, kid, allowedDomains) };
}

/**
 * Handle an agent's push callback, remote and built-in alike. Who is calling is
 * settled here, before the body is read or anything an agent wrote reaches the
 * adapter.
 */
export async function handleAgentCallback(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405 });
  }
  const token = request.headers.get(NOTIFICATION_TOKEN_HEADER);
  const bearer = request.headers
    .get("authorization")
    ?.replace(/^Bearer\s+/i, "")
    .trim();
  if (!token || !bearer) {
    return new Response("missing credentials", { status: 401 });
  }

  const row = await getAgentTaskByToken(token);
  if (!row) return new Response("unknown task", { status: 404 });
  if (isTerminalTaskStatus(row.status)) {
    // The task is over: delivered already, or stopped by a person or by its
    // processing deadline. A 200 (not an error) is deliberate: it retires the
    // agent's retries instead of inviting it to keep hammering a decision that
    // will not change.
    //
    // This read only spares a finished task the verification below. It is not
    // the last word: a stop can land while that verification waits on the
    // agent's key host, so delivery reads the row again before it posts.
    console.log("[notifications] dropping callback for a finished task", {
      agent: row.agentName,
      taskId: row.taskId,
      status: row.status
    });
    return new Response("ok");
  }

  const agent = await getAgent(row.agentName);
  const origin = gateOptions().publicOrigin;
  const pin = agent && (await pinnedKeyOf(agent, origin));
  if (!pin) {
    return refuse(
      row,
      401,
      "the gate has no signing key for the agent, so its callback could not be verified"
    );
  }
  try {
    await verifyAgentCallbackToken(
      bearer,
      pin,
      `${origin}${NOTIFICATIONS_PATH}`
    );
  } catch (err) {
    return refuse(
      row,
      401,
      `the callback signature could not be verified (${(err as Error).message})`
    );
  }

  const snapshot = readSnapshot(await request.json().catch(() => null));
  if (!snapshot) {
    return refuse(
      row,
      400,
      "the callback body was not a valid A2A task notification"
    );
  }
  try {
    await deliverTask(row, agent, snapshot);
  } catch (err) {
    if (err instanceof TaskDeliveryValidationError) {
      return refuse(row, 400, err.message);
    }
    throw err;
  }
  return new Response("ok");
}
