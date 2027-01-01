import { buildDispatchId, contextIdFor } from "../dispatch/dispatch.js";
import type { ResolvedTarget } from "../routing/resolve.js";
import type { CreateAgentTaskInput } from "../storage/agent-tasks.js";
import type { RoutedTurn } from "./types.js";

/**
 * The task a message would start with an agent. Its row fixes what the dispatch
 * and every later join will send, and where it would be is what finds the open
 * task the message joins instead.
 */
export async function taskFor(
  turn: RoutedTurn,
  { agent }: ResolvedTarget
): Promise<CreateAgentTaskInput> {
  return {
    token: await buildDispatchId(turn.eventId, agent),
    taskId: null,
    agentName: agent.name,
    ...turn.ref,
    eventId: turn.eventId,
    startedBy: turn.startedBy,
    contextId: await contextIdFor(agent, agent.contextScope, turn.ref)
  };
}
