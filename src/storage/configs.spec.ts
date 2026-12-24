import { beforeEach, describe, it, expect } from "vitest";
import { getConfig, isAdminChannel, setConfig } from "./configs.js";
import {
  TEST_GATE_OPTIONS,
  installTestAdapter,
  useStorageReset
} from "../testing/index.js";

useStorageReset();

beforeEach(() => {
  installTestAdapter();
});

describe("the config store", () => {
  it("returns null for an absent key", async () => {
    expect(await getConfig("missing_key")).toBeNull();
  });

  it("sets a value and reads it back", async () => {
    await setConfig("my_key", "my_value");
    expect(await getConfig("my_key")).toBe("my_value");
  });

  it("upserts (overwrites) an existing value", async () => {
    await setConfig("over_key", "v1");
    await setConfig("over_key", "v2");
    expect(await getConfig("over_key")).toBe("v2");
  });

  it("answers isAdminChannel from the configured id, exactly", () => {
    const { adminChannelId } = TEST_GATE_OPTIONS;
    expect(isAdminChannel(adminChannelId)).toBe(true);
    expect(isAdminChannel("C_OTHER")).toBe(false);
    expect(isAdminChannel(adminChannelId.toLowerCase())).toBe(false);
    expect(isAdminChannel(`${adminChannelId}2`)).toBe(false);
    expect(isAdminChannel("")).toBe(false);
  });

  it("does not let a stored value move the admin channel", async () => {
    await setConfig("admin_channel_id", "C_OTHER");
    expect(isAdminChannel("C_OTHER")).toBe(false);
    expect(isAdminChannel(TEST_GATE_OPTIONS.adminChannelId)).toBe(true);
  });
});
