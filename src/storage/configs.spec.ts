import { beforeEach, describe, it, expect } from "vitest";
import {
  getAdapterValue,
  getAllowedRemoteAgentDomains,
  isAdminChannel,
  saveAdapterValues
} from "./configs.js";
import {
  registrySql,
  TEST_GATE_OPTIONS,
  useStorageReset
} from "../testing/index.js";
import { installTestAdapter } from "../../test/helpers/adapter.js";

useStorageReset();

beforeEach(() => {
  installTestAdapter();
});

describe("what an adapter keeps", () => {
  it("comes back by its key, and follows a change", async () => {
    await saveAdapterValues({ "user:U1": "Ada", "user:U2": "Grace" });
    await saveAdapterValues({ "user:U1": "Ada L." });

    expect(await getAdapterValue("user:U1")).toBe("Ada L.");
    expect(await getAdapterValue("user:U2")).toBe("Grace");
    expect(await getAdapterValue("user:U3")).toBeNull();
  });

  it("is written only when it changed", async () => {
    const writtenAt = async () =>
      (
        await registrySql<{ updated_at: number }>(
          "SELECT updated_at FROM da_configs WHERE key = 'adapter:user:U1'"
        )
      )[0].updated_at;
    await saveAdapterValues({ "user:U1": "Ada" });
    await registrySql("UPDATE da_configs SET updated_at = 0");

    await saveAdapterValues({ "user:U1": "Ada" });
    expect(await writtenAt()).toBe(0);
    await saveAdapterValues({ "user:U1": "Ada L." });
    expect(await writtenAt()).toBeGreaterThan(0);
  });

  it("cannot be one of core's own values", async () => {
    await saveAdapterValues({
      remote_agent_allowed_domains: '["elsewhere.example.net"]'
    });
    expect(await getAllowedRemoteAgentDomains()).toEqual([]);
  });
});

describe("isAdminChannel", () => {
  it("answers from the configured id, exactly", () => {
    const { adminChannelId } = TEST_GATE_OPTIONS;
    expect(isAdminChannel(adminChannelId)).toBe(true);
    expect(isAdminChannel("C_OTHER")).toBe(false);
    expect(isAdminChannel(adminChannelId.toLowerCase())).toBe(false);
    expect(isAdminChannel(`${adminChannelId}2`)).toBe(false);
    expect(isAdminChannel("")).toBe(false);
  });

  it("does not let a stored value move the admin channel", async () => {
    await registrySql(
      "INSERT INTO da_configs (key, value) VALUES ('admin_channel_id', 'C_OTHER')"
    );
    expect(isAdminChannel("C_OTHER")).toBe(false);
    expect(isAdminChannel(TEST_GATE_OPTIONS.adminChannelId)).toBe(true);
  });
});
