import { describe, it, expect } from "vitest";
import {
  createExecutionContext,
  createScheduledController
} from "cloudflare:test";
import { testEnv as env } from "../../test/helpers/env.js";
import { TEST_GATE_OPTIONS } from "../testing/index.js";
import {
  testAdapter,
  type TestAdapterOptions
} from "../../test/helpers/adapter.js";
import { createGate, type Gate } from "./create-gate.js";

/** The gate's cron, which is its adapter's: core has nothing on one. */

function gateWith(options: TestAdapterOptions = {}): Gate {
  return createGate({
    adapter: testAdapter(options),
    options: TEST_GATE_OPTIONS
  });
}

describe("scheduled", () => {
  const run = (gate: Gate) =>
    gate.scheduled(createScheduledController(), env, createExecutionContext());

  it("runs the adapter's own cron, and a failure of it fails the run", async () => {
    const runs: string[] = [];
    const gate = gateWith({
      scheduled: async () => {
        runs.push("adapter");
        throw new Error("directory unreachable");
      }
    });

    await expect(run(gate)).rejects.toThrow("directory unreachable");
    expect(runs).toEqual(["adapter"]);
  });

  it("does nothing for an adapter that has none", async () => {
    await expect(run(gateWith())).resolves.toBeUndefined();
  });
});
