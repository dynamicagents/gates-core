import { describe, it, expect, beforeEach } from "vitest";
import { BUILTIN_AGENTS } from "../../test/helpers/builtins.js";
import { resolveTargets, type ResolveInput } from "./resolve.js";
import { attachAgentChannel, updateAgent } from "../storage/agents.js";
import { saveChannelNames } from "../storage/channels.js";
import {
  __resetGateForTests,
  registrySql,
  useStorageReset
} from "../testing/index.js";
import { installTestAdapter } from "../../test/helpers/adapter.js";

useStorageReset();

/** What a message in a channel wakes; one starting with `D` is direct here. */
const resolve = (input: Omit<ResolveInput, "direct">) =>
  resolveTargets({ ...input, direct: input.channelId.startsWith("D") });

const names = (ts: Awaited<ReturnType<typeof resolve>>) =>
  ts.map((t) => t.agent.name).sort();

beforeEach(async () => {
  // The built-ins the Slack gate declares.
  installTestAdapter({ builtins: { agents: BUILTIN_AGENTS } });

  // Custom agents: weather is mention-only, sales is a channel_messages co-worker.
  await registrySql(
    "INSERT OR IGNORE INTO da_agents (name, kind, enabled, a2a_endpoint, tenant_id, notify_on, task_deadline_seconds, context_scope) VALUES ('weather','remote',1,'https://example.com/weather','main','mention',3600, 'channel')"
  );
  await registrySql(
    "INSERT OR IGNORE INTO da_agents (name, kind, enabled, a2a_endpoint, tenant_id, notify_on, task_deadline_seconds, context_scope) VALUES ('sales','remote',1,'https://example.com/sales','main','channel_messages',3600, 'channel')"
  );
  await registrySql(
    "INSERT OR IGNORE INTO da_agents (name, kind, enabled, a2a_endpoint, tenant_id, notify_on, task_deadline_seconds, context_scope) VALUES ('off','remote',0,'https://example.com/off','main','channel_messages',3600, 'channel')"
  );

  // C_WEATHER → weather (mention) only. C_MULTI → weather + sales.
  await registrySql(
    "INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name) VALUES ('C_WEATHER','weather')"
  );
  await registrySql(
    "INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name) VALUES ('C_MULTI','weather')"
  );
  await registrySql(
    "INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name) VALUES ('C_MULTI','sales')"
  );
});

describe("resolveTargets — built-in context routing", () => {
  it("the admin channel always includes the admin agent", async () => {
    const t = await resolve({ channelId: "C_ADMIN", text: "hi" });
    expect(t.map((x) => x.agent.name)).toContain("admin");
  });

  it("wakes the admin in that channel and nowhere else", async () => {
    // The first of the three checks that keep the admin's tools in its own
    // channel. A channel that merely has agents on it is not it.
    for (const channelId of ["C_MULTI", "C_WEATHER", "C_NOWHERE", "D999"]) {
      const t = await resolve({ channelId, text: "hi" });
      expect(t.map((x) => x.agent.name)).not.toContain("admin");
    }
  });

  it("wakes a built-in in another channel by the name it shows there", async () => {
    await attachAgentChannel({ agentName: "onboarding", channelId: "C_MULTI" });
    const woken = async (text: string) =>
      names(await resolve({ channelId: "C_MULTI", text }));

    // The declared name, which its row does not hold.
    expect(await woken("ask Onboarding Agent")).toContain("onboarding");
    await updateAgent("onboarding", { displayName: "Welcome Desk" });
    expect(await woken("ask Welcome Desk")).toContain("onboarding");
    expect(await woken("ask Agent Smith")).not.toContain("onboarding");
  });

  it("a DM always includes onboarding (DM is an implicit mention)", async () => {
    const t = await resolve({ channelId: "D999", text: "hello" });
    expect(names(t)).toEqual(["onboarding"]);
  });

  it("wakes no built-in whose row's tenant differs from its name", async () => {
    // Dispatch maps a built-in by its tenant, so a row woken by a name its
    // tenant does not match would only be refused there.
    await registrySql(
      "UPDATE da_agents SET tenant_id = 'other' WHERE name = 'onboarding'"
    );
    expect(await resolve({ channelId: "D999", text: "hi" })).toEqual([]);
  });

  it("wakes only Agents Admin when a gate drops its DM agent", async () => {
    // The DM agent still has a registry row from the previous configuration.
    __resetGateForTests();
    installTestAdapter();
    expect(names(await resolve({ channelId: "C_ADMIN", text: "hi" }))).toEqual([
      "admin"
    ]);
    expect(await resolve({ channelId: "D999", text: "hi" })).toEqual([]);
  });

  it("wakes no agent attached to the admin channel or to direct messages", async () => {
    // The admin's tools refuse to attach one there. Routing does not count on it.
    const builtins = { C_ADMIN: "admin", D999: "onboarding" };
    for (const [channelId, builtin] of Object.entries(builtins)) {
      for (const agentName of ["sales", "weather", "onboarding"]) {
        await attachAgentChannel({ agentName, channelId });
      }
      // Sales wakes on every message where it may, and weather is named.
      const woken = await resolve({ channelId, text: "weather, onboarding?" });
      expect(names(woken)).toEqual([builtin]);
    }
  });

  it("takes the adapter's word for whether a channel is direct", async () => {
    await attachAgentChannel({ agentName: "sales", channelId: "C_PRIVATE" });
    const inside = (direct: boolean) =>
      resolveTargets({ channelId: "C_PRIVATE", direct, text: "hi" });
    expect(names(await inside(true))).toEqual(["onboarding"]);
    expect(names(await inside(false))).toEqual(["sales"]);
  });
});

describe("resolveTargets — the channel's name", () => {
  it("is the saved one, or null for a channel that has none", async () => {
    await saveChannelNames([{ channelId: "C_MULTI", name: "sales-floor" }]);
    const [named] = await resolve({ channelId: "C_MULTI", text: "hi" });
    expect(named.channelName).toBe("sales-floor");

    const [direct] = await resolve({ channelId: "D999", text: "hi" });
    expect(direct.channelName).toBeNull();
  });

  it("does not make a channel the admin channel", async () => {
    await saveChannelNames([
      { channelId: "C_ADMIN", name: "renamed" },
      { channelId: "C_MULTI", name: "da-agents-admin" }
    ]);
    expect(names(await resolve({ channelId: "C_MULTI", text: "hi" }))).toEqual([
      "sales"
    ]);
    expect(names(await resolve({ channelId: "C_ADMIN", text: "hi" }))).toEqual([
      "admin"
    ]);
  });
});

describe("resolveTargets — fan-out (mention vs channel_messages)", () => {
  it("channel_messages agents are always included; mention agents are not", async () => {
    const t = await resolve({ channelId: "C_MULTI", text: "help" });
    expect(names(t)).toEqual(["sales"]); // weather is mention-only, not named
  });

  it("a named mention agent is added alongside proactive agents", async () => {
    const t = await resolve({
      channelId: "C_MULTI",
      text: "weather forecast"
    });
    expect(names(t)).toEqual(["sales", "weather"]);
  });

  it("mention-only agent stays silent without a mention", async () => {
    const t = await resolve({
      channelId: "C_WEATHER",
      text: "forecast"
    });
    expect(t).toHaveLength(0);
  });

  it("mention-only agent fires when named", async () => {
    const t = await resolve({
      channelId: "C_WEATHER",
      text: "weather what is the forecast?"
    });
    expect(names(t)).toEqual(["weather"]);
  });

  it("returns empty for an unconfigured channel", async () => {
    const t = await resolve({ channelId: "C_NOWHERE", text: "?" });
    expect(t).toHaveLength(0);
  });

  it("disabled agents are excluded even when channel_messages", async () => {
    await registrySql(
      "INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name) VALUES ('C_OFF','off')"
    );
    const t = await resolve({ channelId: "C_OFF", text: "hi" });
    expect(t).toHaveLength(0);
  });

  it("matches a mention agent by display name", async () => {
    await registrySql(
      "UPDATE da_agents SET display_name = 'Forecast Service' WHERE name = 'weather'"
    );
    const t = await resolve({
      channelId: "C_MULTI",
      text: "Forecast Service what's up"
    });
    expect(names(t)).toEqual(["sales", "weather"]);
  });
});
