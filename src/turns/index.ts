/**
 * `@dynamicagents/gates-core/turns`: what an adapter's ingress calls with a
 * message or a stop it has verified. The Workflows that carry each out are at
 * `./worker`, for the entry module to export.
 */

export { receiveStop, receiveTurn } from "./receive.js";
export type { InboundStop, InboundTurn } from "./types.js";
