import { describe, it, expect } from "vitest";
import {
  createExecutionContext,
  createScheduledController
} from "cloudflare:test";
import { testEnv as env } from "../../test/helpers/env.js";
import { TEST_GATE_OPTIONS } from "../testing/index.js";
import {
  testAdapter,
  testBuiltins,
  type TestAdapterOptions
} from "../../test/helpers/adapter.js";
import { ADMIN_AGENT, ONBOARDING_AGENT } from "../../test/helpers/builtins.js";
import type { BuiltinAgent } from "../contract/builtins.js";
import { createGate, type Gate } from "./create-gate.js";
import { adapter, GateSetupError } from "./install.js";

/** The gate's cron, which is its adapter's: core has nothing on one. */

function gateWith(options: TestAdapterOptions = {}): Gate {
  return createGate({
    adapter: testAdapter(options),
    options: TEST_GATE_OPTIONS,
    builtins: testBuiltins(options.builtins)
  });
}

describe("built-ins", () => {
  it("refuses to install when the deployment has no built-ins", () => {
    expect(() =>
      // @ts-expect-error A JavaScript caller can still omit builtins.
      createGate({ adapter: testAdapter(), options: TEST_GATE_OPTIONS })
    ).toThrow(/must declare Agents Admin/);
    expect(() => adapter()).toThrow(GateSetupError);
  });

  it.each([
    { agents: [] },
    { agents: [ONBOARDING_AGENT] },
    { agents: [ADMIN_AGENT, ADMIN_AGENT] }
  ])("requires one Agents Admin in $agents", ({ agents }) => {
    expect(() => gateWith({ builtins: { agents } })).toThrow(
      'must declare Agents Admin (name "admin") exactly once'
    );
    expect(() => adapter()).toThrow(GateSetupError);
  });

  it("refuses a context scope that is not one of the scopes", () => {
    const contextScope = "workspace" as BuiltinAgent["contextScope"];
    expect(() =>
      gateWith({
        builtins: {
          agents: [ADMIN_AGENT, { ...ONBOARDING_AGENT, contextScope }]
        }
      })
    ).toThrow(
      'built-in "onboarding": contextScope must be one of agent, channel, thread, got workspace'
    );
    expect(() => adapter()).toThrow(GateSetupError);
  });
});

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
