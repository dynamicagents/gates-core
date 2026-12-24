/**
 * `@dynamicagents/gates-core/storage`: what the gate keeps, as functions any
 * module of a gate calls. The tables behind them are the registry's, a Durable
 * Object core ships (`GateRegistry`, exported from `./worker`), which creates
 * and changes them itself. An adapter keeps its own tables in an object of its
 * own, the same way, with `applySteps`.
 */

export { CONTEXT_SCOPES, type ContextScope } from "../contract/options.js";
export * from "./channels.js";
export * from "./agents.js";
export * from "./agent-tasks.js";
export * from "./hitl-forms.js";
export * from "./configs.js";
export {
  applySteps,
  sqlOf,
  type Sql,
  type SqlValue,
  type TableStep
} from "./tables.js";
