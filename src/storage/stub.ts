import { gateEnv } from "../worker/env.js";
import type { GateRegistry } from "./registry.js";

/**
 * The one name the registry is reached under: a gate serves one deployment, so
 * it has one registry. Another name is another, empty, set of tables.
 */
const REGISTRY_NAME = "registry";

/**
 * The gate's registry, for one call. A stub that has thrown must not be used
 * again, so every call makes its own, which is free.
 *
 * Nothing here retries a call that failed. Many of the registry's writes answer
 * whether this caller was the one to make them, and a write that committed
 * before its reply was lost would answer `false` the second time: a reply
 * nobody posts. Whoever called retries the work it was part of.
 */
export function registry(): DurableObjectStub<GateRegistry> {
  return gateEnv().GATE_REGISTRY.getByName(REGISTRY_NAME);
}
