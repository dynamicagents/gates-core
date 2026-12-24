import { beforeEach, describe, it, expect } from "vitest";
import {
  getConfig,
  isAdminChannel,
  setConfig,
  unsetConfig,
  getPublicUrl,
  recordVerifiedOrigin
} from "./configs.js";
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

  it("unsets a key (row deleted, get returns null)", async () => {
    await setConfig("del_key", "delete_me");
    await unsetConfig("del_key");
    expect(await getConfig("del_key")).toBeNull();
  });

  it("unset is a no-op when the key is absent", async () => {
    await expect(unsetConfig("never_set")).resolves.toBeUndefined();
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

describe("the verified origin", () => {
  it("records a bare origin as the public URL", async () => {
    expect(await getPublicUrl()).toBeNull();
    await recordVerifiedOrigin("https://gw.example.com");
    expect(await getPublicUrl()).toBe("https://gw.example.com");
  });

  it.each([
    "https://gw.example.com/",
    "https://gw.example.com/slack/events",
    "https://gw.example.com?x=1",
    "https://user:pass@gw.example.com",
    "ftp://gw.example.com",
    "gw.example.com",
    ""
  ])("refuses %j, which is not one, and stores nothing", async (value) => {
    // The stored value becomes every token's issuer and the JWKS host, so
    // only an origin may be pinned there.
    await expect(recordVerifiedOrigin(value)).rejects.toThrow(/not an origin/);
    expect(await getPublicUrl()).toBeNull();
  });
});
