/**
 * `@dynamicagents/gates-core/turns`: what an adapter's ingress calls with a
 * message or a stop it has verified. The Workflows that carry each out are at
 * `./worker`, for the entry module to export.
 */

export { receiveStop, receiveTurn } from "./receive.js";
export type { InboundStop, InboundTurn } from "./types.js";
export type { TurnAuthor } from "../dispatch/turn.js";
export { STARTED_BY_PROCESS } from "../storage/agent-tasks.js";

/** Who is speaking, for a built-in agent that reads it off the turn it was sent. */
export { turnAuthorId } from "../dispatch/turn.js";
