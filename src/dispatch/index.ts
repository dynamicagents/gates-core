/**
 * `@dynamicagents/gates-core/dispatch`: sending a turn to an agent, and what
 * follows on its task: joining it, answering or timing out its questions, and
 * asking the agent to stop. What a gate does with a message or a stop from
 * start to end is `./turns`.
 */

export {
  BuiltinUnavailableError,
  buildAgentInstanceKey,
  buildContextId,
  buildDispatchId,
  cancelAgentTask,
  contextIdFor,
  dispatchToAgent,
  joinAgentTask,
  resumeAgentTask,
  timeoutAgentTask,
  type DispatchAgentRef,
  type DispatchPayload,
  type DispatchResult,
  type HitlSubmission,
  type JoinOutcome,
  type ResumeOutcome
} from "./dispatch.js";
export * from "./turn.js";
