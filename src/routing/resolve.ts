import { ADMIN_AGENT_NAME } from "../contract/builtins.js";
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
 * Resolve which agents should receive a channel message. The Gate no longer
 * decides who replies — it fans the turn out to every agent woken by the event
 * and each agent classifies internally whether to respond.
 *
 * Selection:
 *   - The admin channel → the `admin` built-in, always, and no attached agent.
 *   - Direct channels   → every other built-in the gate declares, always (a DM is
 *                         an implicit mention), and no attached agent.
 *   - Any other channel → the agents attached to it: `channel_messages` ones
 *                         always, `mention` ones only when named (machine or
 *                         display name).
 * Returns an empty list when nothing applies — the caller stays silent.
 */
export async function resolveTargets(
  input: ResolveInput
): Promise<ResolvedTarget[]> {
  const text = input.text;
  const isAdmin = isAdminChannel(input.channelId);
  // An agent woken by a message reads it, so attaching one to the admin channel or
  // to somebody's direct messages gives it nothing. The admin's tools refuse to,
  // and this holds without them.
  const channelEntries =
    isAdmin || input.direct ? [] : await getAgentsForChannel(input.channelId);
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
  // The installed host names the built-ins to look up. A registry row's name
  // and tenant id must agree, since dispatch looks up the built-in by tenant.
  for (const { name } of gateBuiltins().agents) {
    const wakes = name === ADMIN_AGENT_NAME ? isAdmin : input.direct;
    if (!wakes) continue;
    const builtin = await getAgent(name);
    if (builtin?.enabled && builtin.tenantId === name) add(builtin);
  }

  return [...byName.values()];
}
