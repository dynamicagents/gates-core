/**
 * `@dynamicagents/gates-core/hitl`: the human-in-the-loop protocol on the A2A
 * side (parsing an agent's form, and the parts an answer or a timeout is sent
 * back as), and a shown prompt's lifecycle: answered, re-opened, closed,
 * expired.
 */

export * from "./protocol.js";
export * from "./lifecycle.js";
