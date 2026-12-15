import { describe, it, expect, beforeEach } from "vitest";
import { testEnv as env } from "../helpers/env.js";
import { resolveTargets } from "../../src/routing/resolve.js";
import {
  SystemConfigKeys,
  setAdminChannelId,
  setAdminIconUrl,
  setAdminDisplayName,
  unsetConfig
} from "../../src/storage/configs.js";
import {
  __resetGateForTests,
  installTestChannel
} from "../../src/testing/index.js";
import { useStorageReset } from "../helpers/storage.js";

useStorageReset();

const names = (ts: Awaited<ReturnType<typeof resolveTargets>>) =>
  ts.map((t) => t.agent.name).sort();

beforeEach(async () => {
  // The built-ins the Slack gate declares; `D…` is the test channel's
  // direct conversation.
  installTestChannel({ builtins: { names: ["admin", "onboarding"] } });
  await setAdminChannelId("C_ADMIN");

  // Custom agents: weather is mention-only, sales is a channel_messages co-worker.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO agents (name, kind, enabled, a2a_endpoint, tenant_id, notify_on, task_deadline_seconds, context_scope) VALUES ('weather','remote',1,'https://example.com/weather','main','mention',3600, 'channel')"
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO agents (name, kind, enabled, a2a_endpoint, tenant_id, notify_on, task_deadline_seconds, context_scope) VALUES ('sales','remote',1,'https://example.com/sales','main','channel_messages',3600, 'channel')"
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO agents (name, kind, enabled, a2a_endpoint, tenant_id, notify_on, task_deadline_seconds, context_scope) VALUES ('off','remote',0,'https://example.com/off','main','channel_messages',3600, 'channel')"
  ).run();

  // C_WEATHER → weather (mention) only. C_MULTI → weather + sales.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ('C_WEATHER','weather')"
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ('C_MULTI','weather')"
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ('C_MULTI','sales')"
  ).run();
});

describe("resolveTargets — built-in context routing", () => {
  it("the admin channel always includes the admin agent", async () => {
    const t = await resolveTargets({ channelId: "C_ADMIN", text: "hi" });
    expect(t.map((x) => x.agent.name)).toContain("admin");
  });

  it("wakes the admin in that channel and nowhere else", async () => {
    // The first of the three checks that keep the admin's tools in its own
    // channel. A channel that merely has agents on it is not it.
    for (const channelId of ["C_MULTI", "C_WEATHER", "C_NOWHERE", "D999"]) {
      const t = await resolveTargets({ channelId, text: "hi" });
      expect(t.map((x) => x.agent.name)).not.toContain("admin");
    }
  });

  it("does not wake the admin while no admin channel is configured", async () => {
    await unsetConfig(SystemConfigKeys.ADMIN_CHANNEL_ID);
    const t = await resolveTargets({ channelId: "C_ADMIN", text: "hi" });
    expect(t.map((x) => x.agent.name)).not.toContain("admin");
  });

  // Routing resolves WHICH agent runs, not how it renders — the admin's
  // avatar/display name are layered on at delivery time by
  // `agentRenderIdentity` (see test/storage/agents.spec.ts).
  it("returns the shared admin row unmodified by the admin's own overrides", async () => {
    await setAdminIconUrl("https://gw.example.com/icons/admin/abc.jpg");
    await setAdminDisplayName("Ops Bot");
    const t = await resolveTargets({ channelId: "C_ADMIN", text: "hi" });
    const admin = t.find((x) => x.agent.name === "admin");
    expect(admin?.agent.iconUrl ?? null).toBeNull();
    expect(admin?.agent.displayName).toBe("Agents Admin");
  });

  it("a DM always includes onboarding (DM is an implicit mention)", async () => {
    const t = await resolveTargets({ channelId: "D999", text: "hello" });
    expect(names(t)).toEqual(["onboarding"]);
  });

  it("wakes no built-in whose row's tenant differs from its name", async () => {
    // Dispatch maps a built-in by its tenant, so a row woken by a name its
    // tenant does not match would only be refused there.
    await env.DB.prepare(
      "UPDATE agents SET tenant_id = 'other' WHERE name = 'onboarding'"
    ).run();
    expect(await resolveTargets({ channelId: "D999", text: "hi" })).toEqual([]);
  });

  it("wakes no built-in for a channel that declares none", async () => {
    // The seeded rows are still there; a channel without built-ins never
    // names them, so neither the admin channel nor a DM reaches one.
    __resetGateForTests();
    installTestChannel();
    expect(await resolveTargets({ channelId: "C_ADMIN", text: "hi" })).toEqual(
      []
    );
    expect(await resolveTargets({ channelId: "D999", text: "hi" })).toEqual([]);
  });

  it("asks the channel whether it is direct, and for its name", async () => {
    __resetGateForTests();
    installTestChannel({
      builtins: { names: ["admin", "onboarding"] },
      isDirect: (ref) => ref.channelId === "C_PRIVATE",
      channelNames: { C_PRIVATE: "private-chat" }
    });
    const t = await resolveTargets({ channelId: "C_PRIVATE", text: "hi" });
    expect(names(t)).toEqual(["onboarding"]);
    expect(t[0].channelName).toBe("private-chat");
    expect(
      names(await resolveTargets({ channelId: "D999", text: "hi" }))
    ).toEqual([]);
  });
});

describe("resolveTargets — fan-out (mention vs channel_messages)", () => {
  it("channel_messages agents are always included; mention agents are not", async () => {
    const t = await resolveTargets({ channelId: "C_MULTI", text: "help" });
    expect(names(t)).toEqual(["sales"]); // weather is mention-only, not named
  });

  it("a named mention agent is added alongside proactive agents", async () => {
    const t = await resolveTargets({
      channelId: "C_MULTI",
      text: "weather forecast"
    });
    expect(names(t)).toEqual(["sales", "weather"]);
  });

  it("mention-only agent stays silent without a mention", async () => {
    const t = await resolveTargets({
      channelId: "C_WEATHER",
      text: "forecast"
    });
    expect(t).toHaveLength(0);
  });

  it("mention-only agent fires when named", async () => {
    const t = await resolveTargets({
      channelId: "C_WEATHER",
      text: "weather what is the forecast?"
    });
    expect(names(t)).toEqual(["weather"]);
  });

  it("returns empty for an unconfigured channel", async () => {
    const t = await resolveTargets({ channelId: "C_NOWHERE", text: "?" });
    expect(t).toHaveLength(0);
  });

  it("disabled agents are excluded even when channel_messages", async () => {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO agent_channels (channel_id, agent_name) VALUES ('C_OFF','off')"
    ).run();
    const t = await resolveTargets({ channelId: "C_OFF", text: "hi" });
    expect(t).toHaveLength(0);
  });

  it("matches a mention agent by display name", async () => {
    await env.DB.prepare(
      "UPDATE agents SET display_name = 'Forecast Service' WHERE name = 'weather'"
    ).run();
    const t = await resolveTargets({
      channelId: "C_MULTI",
      text: "Forecast Service what's up"
    });
    expect(names(t)).toEqual(["sales", "weather"]);
  });
});
