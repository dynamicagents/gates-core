import type { DispatchAgentRef } from "../dispatch/dispatch.js";
import type { AgentRow } from "../storage/agents.js";
import {
  agentRenderIdentity,
  getAgent,
  getAgentsForChannel
} from "../storage/agents.js";
import { getChannelName } from "../storage/channels.js";
import { isAdminChannel } from "../storage/configs.js";
import { gateBuiltins } from "../worker/install.js";
import { findAllAgentNameMentions } from "./parse.js";

/** The dispatch settings captured when routing wakes an agent. */
export interface ResolvedTarget {
  agent: DispatchAgentRef & Pick<AgentRow, "contextScope">;
  /** Display name of the channel, resolved once for the whole fan-out. */
  channelName: string | null;
}

export interface ResolveInput {
  channelId: string;
  /** Whether it is a direct conversation with one person. */
  direct: boolean;
  text: string;
}

/**
 * The built-in woken in the admin channel. Core decides which channel that is
 * (an equality test against the configured admin channel id), so core names the
 * agent it wakes there too; every other built-in the gate declares is woken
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
 *   - The admin channel → the `admin` built-in (always).
 *   - Direct channels   → every other built-in the gate declares
 *                         (always; a DM is an implicit mention).
 * Returns an empty list when nothing applies — the caller stays silent.
 */
export async function resolveTargets(
  input: ResolveInput
): Promise<ResolvedTarget[]> {
  const text = input.text;
  const channelEntries = await getAgentsForChannel(input.channelId);
  const isAdmin = isAdminChannel(input.channelId);
  const channelName = await getChannelName(input.channelId);

  const byName = new Map<string, ResolvedTarget>();
  const add = ({
    name,
    kind,
    a2aEndpoint,
    tenantId,
    contextScope
  }: AgentRow) => {
    if (!byName.has(name)) {
      byName.set(name, {
        agent: { name, kind, a2aEndpoint, tenantId, contextScope },
        channelName
      });
    }
  };

  // Channel agents: proactive always; mention-only when named (machine or display).
  const namesOf = (agent: AgentRow) => [
    agent.name,
    agentRenderIdentity(agent).displayName
  ];
  const mentioned = new Set(
    findAllAgentNameMentions(text, channelEntries.flatMap(namesOf)).map(
      (name) => name.toLowerCase()
    )
  );
  for (const agent of channelEntries) {
    if (
      agent.notifyOn === "channel_messages" ||
      namesOf(agent).some((name) => mentioned.has(name.toLowerCase()))
    ) {
      add(agent);
    }
  }

  // The admin channel → admin built-in (proactive co-worker). This is the first
  // of the three independent checks that keep the admin's tools inside its own
  // channel; dispatch and the mounted tenant are the other two.
  //
  // A gate without built-ins wakes none: the names come from the installed
  // host, and a name it does not declare is never looked up. Each name is
  // both a registry row's name and its tenant id, which is what dispatch checks,
  // so a row that differs is not woken here only to be refused there.
  for (const { name } of gateBuiltins()?.agents ?? []) {
    const wakes = name === ADMIN_AGENT_NAME ? isAdmin : input.direct;
    if (!wakes) continue;
    const builtin = await getAgent(name);
    if (builtin?.enabled && builtin.tenantId === name) add(builtin);
  }

  return [...byName.values()];
}
