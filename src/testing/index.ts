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

export {
  TEST_GATE_OPTIONS,
  installTestAdapter,
  testAdapter,
  type TestAdapter,
  type TestAdapterBuiltins,
  type TestAdapterCall,
  type TestAdapterFallible,
  type TestAdapterOptions
} from "./test-adapter.js";
