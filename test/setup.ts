import { beforeEach } from "vitest";
import { __resetGateForTests, clearJwksCache } from "../src/testing/index.js";

// Module state every spec starts without, whatever it tests. A spec file
// shares one isolate across its cases, so the JWKS cache would carry one case's
// stubbed keys into the next, and an installed gate would answer a case that
// installs its own. Storage is the exception: replaying the schema costs real
// time, so a spec that touches it declares `useStorageReset()` itself.
beforeEach(() => {
  clearJwksCache();
  __resetGateForTests();
});
