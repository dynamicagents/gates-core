/**
 * `@dynamicagents/gates-core/storage`: what the gate keeps, as functions any
 * module of a gate calls. The tables behind them are the registry's, a Durable
 * Object core ships (`GateRegistry`, exported from `./worker`), which creates
 * and changes them itself. What an adapter keeps goes in there too, as
 * `saveAdapterValues`.
 */

export { CONTEXT_SCOPES, type ContextScope } from "../contract/options.js";
export * from "./channels.js";
export * from "./agents.js";
export * from "./agent-tasks.js";
export * from "./hitl-forms.js";
export * from "./configs.js";
