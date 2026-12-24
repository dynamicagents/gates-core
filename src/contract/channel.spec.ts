import { afterEach, describe, expect, it } from "vitest";
import { __resetGateForTests } from "../testing/index.js";
import {
  GateSetupError,
  channel,
  createGate,
  gateOptions
} from "../worker/index.js";
import {
  CHANNEL_CONTRACT_VERSION,
  defineChannel,
  type ChannelAdapter
} from "./channel.js";
import type { GateOptions } from "./options.js";

const OPTIONS: GateOptions = {
  adminChannelId: "C_ADMIN",
  hitlTtlSeconds: 7 * 24 * 60 * 60,
  defaultTaskDeadlineSeconds: 60 * 60,
  taskRetentionSeconds: 30 * 24 * 60 * 60,
  defaultContextScope: "channel"
};

function unused(): never {
  throw new Error("not reached by these specs");
}

/** A channel that answers nothing: these specs only install it. */
function inertChannel(contractVersion?: number): ChannelAdapter {
  return defineChannel({
    name: "inert",
    ...(contractVersion === undefined ? {} : { contractVersion }),
    isDirect: () => false,
    turnInstant: () => new Date(0).toISOString(),
    sanitize: (text) => text,
    sanitizeName: (name) => name,
    deliver: unused,
    askHuman: unused,
    updateHumanPrompt: unused,
    notify: unused,
    taskLedgerChanged: async () => {}
  });
}

afterEach(() => {
  __resetGateForTests();
});

describe("defineChannel", () => {
  it("stamps the contract version the channel compiled against", () => {
    expect(inertChannel().contractVersion).toBe(CHANNEL_CONTRACT_VERSION);
  });
});

describe("createGate", () => {
  it("installs the channel and options every reader sees", () => {
    const installed = inertChannel();
    createGate({ channel: installed, options: OPTIONS });

    expect(channel()).toBe(installed);
    expect(gateOptions()).toEqual(OPTIONS);
  });

  it("refuses a channel built against another contract version, naming both", () => {
    const skewed = inertChannel(CHANNEL_CONTRACT_VERSION + 1);

    expect(() => createGate({ channel: skewed, options: OPTIONS })).toThrow(
      GateSetupError
    );
    expect(() => createGate({ channel: skewed, options: OPTIONS })).toThrow(
      `channel "inert" was built against channel contract v${CHANNEL_CONTRACT_VERSION + 1}, ` +
        `but this @dynamicagents/gates-core speaks v${CHANNEL_CONTRACT_VERSION}`
    );
    // A refused install leaves nothing behind for a reader to find.
    expect(() => channel()).toThrow(GateSetupError);
  });

  it("refuses a second install in the same isolate", () => {
    createGate({ channel: inertChannel(), options: OPTIONS });

    expect(() =>
      createGate({ channel: inertChannel(), options: OPTIONS })
    ).toThrow(/already installed/);
  });

  it.each([
    ["hitlTtlSeconds", 0],
    ["defaultTaskDeadlineSeconds", -1],
    ["taskRetentionSeconds", 1.5],
    ["hitlTtlSeconds", Number.NaN]
  ] as const)("refuses %s = %s", (key, value) => {
    expect(() =>
      createGate({
        channel: inertChannel(),
        options: { ...OPTIONS, [key]: value }
      })
    ).toThrow(new RegExp(`gate option ${key} must be a positive whole number`));
  });

  // What a deployment's unset variable, or a careless paste, turns into.
  it.each([undefined, "", "  ", " C_ADMIN", "C_ADMIN\n"])(
    "refuses adminChannelId = %j",
    (adminChannelId) => {
      expect(() =>
        createGate({
          channel: inertChannel(),
          options: { ...OPTIONS, adminChannelId: adminChannelId as string }
        })
      ).toThrow(/gate option adminChannelId must be the id/);
      expect(() => channel()).toThrow(GateSetupError);
    }
  );

  it("refuses a default context scope that is not one of the scopes", () => {
    expect(() =>
      createGate({
        channel: inertChannel(),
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
        channel: inertChannel(),
        options: { ...OPTIONS, taskRetentionSeconds: OPTIONS.hitlTtlSeconds }
      })
    ).toThrow(/taskRetentionSeconds .* must exceed hitlTtlSeconds/);
  });
});

describe("before any install", () => {
  it("channel() throws, naming where createGate belongs", () => {
    expect(() => channel()).toThrow(GateSetupError);
    expect(() => channel()).toThrow(/top level of the Worker's entry module/);
  });

  it("gateOptions() throws", () => {
    expect(() => gateOptions()).toThrow(GateSetupError);
  });

  it("is where __resetGateForTests leaves a gate that was installed", () => {
    createGate({ channel: inertChannel(), options: OPTIONS });
    __resetGateForTests();

    expect(() => gateOptions()).toThrow(GateSetupError);
  });
});
