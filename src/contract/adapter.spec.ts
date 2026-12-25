import { afterEach, describe, expect, it } from "vitest";
import { testBuiltins } from "../../test/helpers/adapter.js";
import { __resetGateForTests } from "../testing/index.js";
import { createGate } from "../worker/create-gate.js";
import { GateSetupError, adapter, gateOptions } from "../worker/install.js";
import {
  ADAPTER_CONTRACT_VERSION,
  defineAdapter,
  type GateAdapter
} from "./adapter.js";
import type { GateOptions } from "./options.js";

const OPTIONS: GateOptions = {
  publicOrigin: "https://gate.test",
  adminChannelId: "C_ADMIN",
  hitlTtlSeconds: 7 * 24 * 60 * 60,
  defaultTaskDeadlineSeconds: 60 * 60,
  taskRetentionSeconds: 30 * 24 * 60 * 60,
  defaultContextScope: "channel"
};

const CONFIG = { options: OPTIONS, builtins: testBuiltins() };

function unused(): never {
  throw new Error("not reached by these specs");
}

/** An adapter that answers nothing: these specs only install it. */
function inertAdapter(contractVersion?: number): GateAdapter {
  return defineAdapter({
    name: "inert",
    ...(contractVersion === undefined ? {} : { contractVersion }),
    sanitize: (text) => text,
    deliver: unused,
    askHuman: unused,
    updateHumanPrompt: unused,
    notify: unused,
    workStarted: unused,
    workEnded: unused
  });
}

afterEach(() => {
  __resetGateForTests();
});

describe("defineAdapter", () => {
  it("stamps the contract version the adapter compiled against", () => {
    expect(inertAdapter().contractVersion).toBe(ADAPTER_CONTRACT_VERSION);
  });
});

describe("createGate", () => {
  it("installs the adapter and options every reader sees", () => {
    const installed = inertAdapter();
    createGate({ ...CONFIG, adapter: installed });

    expect(adapter()).toBe(installed);
    expect(gateOptions()).toEqual(OPTIONS);
  });

  it("refuses an adapter built against another contract version, naming both", () => {
    const skewed = inertAdapter(ADAPTER_CONTRACT_VERSION + 1);

    expect(() => createGate({ ...CONFIG, adapter: skewed })).toThrow(
      GateSetupError
    );
    expect(() => createGate({ ...CONFIG, adapter: skewed })).toThrow(
      `adapter "inert" was built against adapter contract v${ADAPTER_CONTRACT_VERSION + 1}, ` +
        `but this @dynamicagents/gates-core speaks v${ADAPTER_CONTRACT_VERSION}`
    );
    // A refused install leaves nothing behind for a reader to find.
    expect(() => adapter()).toThrow(GateSetupError);
  });

  it("refuses a second install in the same isolate", () => {
    createGate({ ...CONFIG, adapter: inertAdapter() });

    expect(() => createGate({ ...CONFIG, adapter: inertAdapter() })).toThrow(
      /already installed/
    );
  });

  it.each([
    ["hitlTtlSeconds", 0],
    ["defaultTaskDeadlineSeconds", -1],
    ["taskRetentionSeconds", 1.5],
    ["hitlTtlSeconds", Number.NaN]
  ] as const)("refuses %s = %s", (key, value) => {
    expect(() =>
      createGate({
        ...CONFIG,
        adapter: inertAdapter(),
        options: { ...OPTIONS, [key]: value }
      })
    ).toThrow(new RegExp(`gate option ${key} must be a positive whole number`));
  });

  it.each([
    undefined,
    "",
    "gate.test",
    "https://gate.test/",
    "https://gate.test/slack/events",
    "https://gate.test?x=1",
    "https://user:pass@gate.test",
    "https://Gate.test",
    "http://gate.test"
  ])("refuses publicOrigin = %j, which is no bare origin", (publicOrigin) => {
    expect(() =>
      createGate({
        ...CONFIG,
        adapter: inertAdapter(),
        options: { ...OPTIONS, publicOrigin: publicOrigin as string }
      })
    ).toThrow(/gate option publicOrigin must be the gate's address/);
    expect(() => adapter()).toThrow(GateSetupError);
  });

  // What a deployment's unset variable, or a careless paste, turns into.
  it.each([undefined, "", "  ", " C_ADMIN", "C_ADMIN\n"])(
    "refuses adminChannelId = %j",
    (adminChannelId) => {
      expect(() =>
        createGate({
          ...CONFIG,
          adapter: inertAdapter(),
          options: { ...OPTIONS, adminChannelId: adminChannelId as string }
        })
      ).toThrow(/gate option adminChannelId must be the id/);
      expect(() => adapter()).toThrow(GateSetupError);
    }
  );

  it("refuses an option the adapter's platform cannot work with", () => {
    const picky: GateAdapter = {
      ...inertAdapter(),
      checkOptions({ adminChannelId }) {
        throw new GateSetupError(`${adminChannelId} is no channel of ours`);
      }
    };
    expect(() => createGate({ ...CONFIG, adapter: picky })).toThrow(
      "C_ADMIN is no channel of ours"
    );
    expect(() => adapter()).toThrow(GateSetupError);
  });

  it("refuses a default context scope that is not one of the scopes", () => {
    expect(() =>
      createGate({
        ...CONFIG,
        adapter: inertAdapter(),
        options: {
          ...OPTIONS,
          defaultContextScope: "workspace" as GateOptions["defaultContextScope"]
        }
      })
    ).toThrow(
      /gate option defaultContextScope must be one of agent, channel, thread/
    );
  });

  it("refuses a retention that does not outlast an open prompt", () => {
    expect(() =>
      createGate({
        ...CONFIG,
        adapter: inertAdapter(),
        options: { ...OPTIONS, taskRetentionSeconds: OPTIONS.hitlTtlSeconds }
      })
    ).toThrow(/taskRetentionSeconds .* must exceed hitlTtlSeconds/);
  });
});

describe("before any install", () => {
  it("adapter() throws, naming where createGate belongs", () => {
    expect(() => adapter()).toThrow(GateSetupError);
    expect(() => adapter()).toThrow(/top level of the Worker's entry module/);
  });

  it("gateOptions() throws", () => {
    expect(() => gateOptions()).toThrow(GateSetupError);
  });

  it("is where __resetGateForTests leaves a gate that was installed", () => {
    createGate({ ...CONFIG, adapter: inertAdapter() });
    __resetGateForTests();

    expect(() => gateOptions()).toThrow(GateSetupError);
  });
});
