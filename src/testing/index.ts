/**
 * `@dynamicagents/gates-core/testing`: what a spec needs and a deployment never
 * does. A separate subpath so it cannot enter a runtime graph.
 */

/**
 * Uninstall the gate, so the next `createGate` starts clean. A spec file shares
 * one isolate across its cases, so without this the first case's adapter would
 * answer every later one.
 */
export { resetInstalledGate as __resetGateForTests } from "../worker/install.js";

/**
 * Empty the isolate's JWKS cache. A spec file shares one isolate across its
 * cases, so without this one case's stubbed keys would answer the next, which
 * fetches the same `jku` from a fresh stub with a fresh key pair. Call it in a
 * `beforeEach` of every spec that verifies a signature.
 */
export { clearJwksCache } from "../a2a/signing-keys.js";

export { registrySql, useStorageReset } from "./storage.js";

export { TEST_GATE_OPTIONS } from "./options.js";

export {
  agentMessage,
  makeSnapshot,
  makeStatusUpdate,
  makeTask,
  notificationBody,
  statusEnvelope,
  taskEnvelope,
  userMessage,
  type TaskFixture
} from "./a2a.js";

export {
  accepts,
  agentEndpoint,
  cancels,
  refuses,
  repliesInline,
  type AgentAnswer,
  type AgentRequest
} from "./agent.js";

export { approvalForm, choiceForm } from "./forms.js";

/** What is installed, and what was sent: for asserting on, never for a gate to read. */
export { adapter, gateBuiltins, gateOptions } from "../worker/install.js";
export { dataOf, partsText } from "../a2a/parts.js";
export { renderTurn } from "../dispatch/turn.js";

/**
 * What core does as a task goes along. A spec calls these to put a task or a prompt
 * where its case starts; a gate leaves them to core.
 */
export { deliverHitlRequest } from "../notifications/hitl.js";
export {
  completeAgentTask,
  createAgentTask,
  getAgentTaskByToken,
  getOpenAgentTaskInThread,
  suspendForInput
} from "../storage/agent-tasks.js";
export { setAllowedRemoteAgentDomains } from "../storage/configs.js";
export {
  cancelHitlFormsByToken,
  createHitlForm,
  getHitlForm,
  setHitlFormPromptMessageId
} from "../storage/hitl-forms.js";
