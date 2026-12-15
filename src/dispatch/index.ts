/**
 * `@dynamicagents/gates-core/dispatch`: sending a turn to an agent, and what
 * follows on its task: joining it, answering or timing out its questions,
 * stopping it, and the ledger's park / wake / drain transitions.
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
  type DispatchMetadata,
  type DispatchPayload,
  type DispatchResult,
  type HitlSubmission,
  type JoinOutcome,
  type ResumeOutcome
} from "./dispatch.js";
export * from "./cancel.js";
export * from "./ledger.js";
export * from "./turn.js";
