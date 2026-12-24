import { describe, it, expect, beforeEach } from "vitest";
import { BUILTIN_AGENTS } from "../../test/helpers/builtins.js";
import { resolveTargets } from "./resolve.js";
import { saveChannelNames } from "../storage/channels.js";
import { setAdminIconUrl, setAdminDisplayName } from "../storage/configs.js";
import {
  __resetGateForTests,
  installTestAdapter,
  registrySql,
  useStorageReset
} from "../testing/index.js";

useStorageReset();

const names = (ts: Awaited<ReturnType<typeof resolveTargets>>) =>
  ts.map((t) => t.agent.name).sort();

beforeEach(async () => {
  // The built-ins the Slack gate declares; `D…` is the test adapter's
  // direct conversation.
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

  // Routing resolves WHICH agent runs, not how it renders — the admin's
  // avatar/display name are layered on at delivery time by
  // `agentRenderIdentity` (see src/storage/agents.spec.ts).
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
    await registrySql(
      "UPDATE da_agents SET tenant_id = 'other' WHERE name = 'onboarding'"
    );
    expect(await resolveTargets({ channelId: "D999", text: "hi" })).toEqual([]);
  });

  it("wakes no built-in for an adapter that declares none", async () => {
    // Their rows are still there; an adapter without built-ins never
    // names them, so neither the admin channel nor a DM reaches one.
    __resetGateForTests();
    installTestAdapter();
    expect(await resolveTargets({ channelId: "C_ADMIN", text: "hi" })).toEqual(
      []
    );
    expect(await resolveTargets({ channelId: "D999", text: "hi" })).toEqual([]);
  });

  it("asks the adapter whether a channel is direct", async () => {
    __resetGateForTests();
    installTestAdapter({
      builtins: { agents: BUILTIN_AGENTS },
      isDirect: (ref) => ref.channelId === "C_PRIVATE"
    });
    const t = await resolveTargets({ channelId: "C_PRIVATE", text: "hi" });
    expect(names(t)).toEqual(["onboarding"]);
    expect(
      names(await resolveTargets({ channelId: "D999", text: "hi" }))
    ).toEqual([]);
  });
});

describe("resolveTargets — the channel's name", () => {
  it("is the saved one, or null for a channel that has none", async () => {
    await saveChannelNames([{ channelId: "C_MULTI", name: "sales-floor" }]);
    const [named] = await resolveTargets({ channelId: "C_MULTI", text: "hi" });
    expect(named.channelName).toBe("sales-floor");

    const [direct] = await resolveTargets({ channelId: "D999", text: "hi" });
    expect(direct.channelName).toBeNull();
  });

  it("does not make a channel the admin channel", async () => {
    await saveChannelNames([
      { channelId: "C_ADMIN", name: "renamed" },
      { channelId: "C_MULTI", name: "da-agents-admin" }
    ]);
    expect(
      names(await resolveTargets({ channelId: "C_MULTI", text: "hi" }))
    ).toEqual(["sales"]);
    expect(
      names(await resolveTargets({ channelId: "C_ADMIN", text: "hi" }))
    ).toEqual(["admin"]);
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
    await registrySql(
      "INSERT OR IGNORE INTO da_agent_channels (channel_id, agent_name) VALUES ('C_OFF','off')"
    );
    const t = await resolveTargets({ channelId: "C_OFF", text: "hi" });
    expect(t).toHaveLength(0);
  });

  it("matches a mention agent by display name", async () => {
    await registrySql(
      "UPDATE da_agents SET display_name = 'Forecast Service' WHERE name = 'weather'"
    );
    const t = await resolveTargets({
      channelId: "C_MULTI",
      text: "Forecast Service what's up"
    });
    expect(names(t)).toEqual(["sales", "weather"]);
  });
});
