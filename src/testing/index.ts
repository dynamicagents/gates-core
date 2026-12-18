/**
 * `@dynamicagents/gates-core/testing`: what a spec needs and a deployment never
 * does. A separate subpath so it cannot enter a runtime graph.
 */

import { resetIssuerCache } from "../dispatch/dispatch.js";
import { resetInstalledGate } from "../worker/install.js";

/**
 * Uninstall the gate, so the next `createGate` starts clean, and forget the
 * public origin dispatch memoized from storage. A spec file shares one isolate
 * across its cases, and both are module state, so without this the first
 * case's channel and origin would answer every later case.
 */
export function __resetGateForTests(): void {
  resetInstalledGate();
  resetIssuerCache();
}

/**
 * Empty the isolate's JWKS cache. A spec file shares one isolate across its
 * cases, so without this one case's stubbed keys would answer the next, which
 * fetches the same `jku` from a fresh stub with a fresh key pair. Call it in a
 * `beforeEach` of every spec that verifies a signature.
 */
export { clearJwksCache } from "../a2a/card-verify.js";

export {
  STATEMENT_BREAKPOINT,
  schemaStatements,
  useStorageReset
} from "./storage.js";

export {
  TEST_GATE_OPTIONS,
  installTestChannel,
  testChannel,
  type TestChannel,
  type TestChannelBuiltins,
  type TestChannelCall,
  type TestChannelFallible,
  type TestChannelOptions
} from "./test-channel.js";
