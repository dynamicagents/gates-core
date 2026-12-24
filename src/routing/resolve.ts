import type { AgentRow } from "../storage/agents.js";
import { getAgent, getAgentsForChannel } from "../storage/agents.js";
import { getChannelName } from "../storage/channels.js";
import { isAdminChannel } from "../storage/configs.js";
import { adapter } from "../worker/install.js";
import { findAllAgentNameMentions } from "./parse.js";

/** A resolved agent target plus the cleaned prompt. */
export interface ResolvedTarget {
  kind: "agent";
  agent: AgentRow;
  /** Original user text. */
  text: string;
  /** Display name of the channel, resolved once for the whole fan-out. */
  channelName: string | null;
}

export interface ResolveInput {
  channelId: string;
  text: string;
}

/**
 * The built-in woken in the admin channel. Core decides which channel that is
 * (an equality test against the configured admin channel id), so core names the
 * agent it wakes there too; every other built-in the adapter declares is woken
 * in a direct conversation instead.
 */
const ADMIN_AGENT_NAME = "admin";

/**
 * Resolve which agents should receive a channel message. The Gate no longer
 * decides who replies — it fans the turn out to every agent woken by the event
 * and each agent classifies internally whether to respond.
 *
 * Selection:
 *   - `channel_messages` agents on the channel → always.
 *   - `mention` agents on the channel → only when named (machine or display name).
 *   - The admin channel → the `admin` built-in (always; it's a channel_messages agent).
 *   - Direct channels   → every other built-in the installed adapter declares
 *                         (always; a DM is an implicit mention).
 * Returns an empty list when nothing applies — the caller stays silent.
 */
export async function resolveTargets(
  input: ResolveInput
): Promise<ResolvedTarget[]> {
  const text = input.text;
  const channelEntries = await getAgentsForChannel(input.channelId);
  const isAdmin = isAdminChannel(input.channelId);
  const isDm = adapter().isDirect({ channelId: input.channelId });
  const channelName = await getChannelName(input.channelId);

  const byName = new Map<string, ResolvedTarget>();
  const add = (agent: AgentRow) => {
    if (!byName.has(agent.name))
      byName.set(agent.name, {
        kind: "agent",
        agent,
        text,
        channelName
      });
  };

  // Channel agents: proactive always; mention-only when named (machine or display).
  const mentionNames = channelEntries.flatMap((a) => {
    const names = [a.name];
    if (a.displayName) names.push(a.displayName);
    return names;
  });
  const mentioned = new Set(
    findAllAgentNameMentions(text, mentionNames).map((n) => n.toLowerCase())
  );
  for (const agent of channelEntries) {
    if (agent.notifyOn === "channel_messages") {
      add(agent);
      continue;
    }

    if (
      mentioned.has(agent.name) ||
      (agent.displayName != null &&
        mentioned.has(agent.displayName.toLowerCase()))
    ) {
      add(agent);
    }
  }

  // The admin channel → admin built-in (proactive co-worker). This is the first
  // of the three independent checks that keep the admin's tools inside its own
  // channel; dispatch and the mounted tenant are the other two.
  //
  // Its avatar and display name are NOT layered on here: the admin's are stored
  // apart from its shared registry row, and which to render is resolved at
  // delivery time (see `agentRenderIdentity`). Overriding the row here too would
  // be a second source of truth for the same thing.
  //
  // An adapter without built-ins wakes none: the names come from the installed
  // adapter, and a name it does not declare is never looked up. Each name is
  // both a registry row's name and its tenant id, which is what dispatch checks,
  // so a row that differs is not woken here only to be refused there.
  for (const { name } of adapter().builtins?.agents ?? []) {
    const wakes = name === ADMIN_AGENT_NAME ? isAdmin : isDm;
    if (!wakes) continue;
    const builtin = await getAgent(name);
    if (builtin?.enabled && builtin.tenantId === name) add(builtin);
  }

  return [...byName.values()];
}
