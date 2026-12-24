import { beforeEach, describe, it, expect } from "vitest";
import { BUILTIN_AGENTS } from "../../test/helpers/builtins.js";
import {
  attachAgentChannel,
  detachAgentChannel,
  getAgent,
  listAgents,
  getAgentsForChannel,
  getAgentInChannel,
  agentRenderIdentity,
  registerAgent,
  updateAgent
} from "./agents.js";
import {
  getAdminDisplayName,
  setAdminDisplayName,
  setAdminIconUrl
} from "./configs.js";
import {
  TEST_GATE_OPTIONS,
  installTestAdapter,
  registrySql,
  useStorageReset
} from "../testing/index.js";

useStorageReset();

// The models read the installed gate: `sanitizeName` on every display-name
// write, and the default task deadline and retention from its options.
beforeEach(() => {
  installTestAdapter({ builtins: { agents: BUILTIN_AGENTS } });
});

const DEFAULT_TASK_DEADLINE_SECONDS =
  TEST_GATE_OPTIONS.defaultTaskDeadlineSeconds;
const DEFAULT_CONTEXT_SCOPE = TEST_GATE_OPTIONS.defaultContextScope;

describe("agents", () => {
  it("has a row for each built-in the adapter declares", async () => {
    const admin = await getAgent("admin");
    // `kind` says only where an agent runs; `tenantId` says which one it is.
    // Both built-ins are `local`, and the spec below pins the tenants.
    expect(admin?.kind).toBe("local");
    expect(admin?.displayName).toBe("Agents Admin");
    expect(admin?.enabled).toBe(true);

    const onboarding = await getAgent("onboarding");
    expect(onboarding?.kind).toBe("local");
    expect(onboarding?.displayName).toBe("Onboarding Agent");
  });

  it("gives a built-in its own name as its tenant id", async () => {
    // Dispatch maps a built-in to an identity by its tenant, so an empty or
    // wrong one here stops built-in dispatch resolving at all.
    expect((await getAgent("admin"))?.tenantId).toBe("admin");
    expect((await getAgent("onboarding"))?.tenantId).toBe("onboarding");
  });

  it("refuses a row with no tenant, and one with an empty tenant", async () => {
    // `NOT NULL` with no default, plus a CHECK — "required" is the database's
    // rule rather than every insert remembering. Without the CHECK, `''` would
    // satisfy NOT NULL and become the sentinel this column exists to avoid.
    // Every other required column is supplied, so the rejection can only be
    // about the tenant this test is named for.
    await expect(
      registrySql(
        "INSERT INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, task_deadline_seconds, context_scope) VALUES ('no-tenant', 'remote', 1, 'mention', 'https://example.com/x', 3600, 'channel')"
      )
    ).rejects.toThrow();

    await expect(
      registrySql(
        "INSERT INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope) VALUES ('empty-tenant', 'remote', 1, 'mention', 'https://example.com/x', '', 3600, 'channel')"
      )
    ).rejects.toThrow();
  });

  it("listAgents returns at least the built-ins", async () => {
    const agents = await listAgents();
    const names = agents.map((a) => a.name);
    expect(names).toContain("admin");
    expect(names).toContain("onboarding");
  });

  it("resolves an agent for a mapped channel", async () => {
    // Insert a custom agent directly, then map it to a channel.
    await registrySql(
      "INSERT OR IGNORE INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope) VALUES ('custom-x', 'remote', 1, 'mention', 'https://example.com/custom-x', 'main', 3600, 'channel')"
    );
    await registrySql(
      "INSERT INTO da_agent_channels (channel_id, agent_name) VALUES ('C_MAP', 'custom-x')"
    );
    const all = await getAgentsForChannel("C_MAP");
    expect(all.map((a) => a.name)).toContain("custom-x");
    expect(await getAgentInChannel("C_MAP", "custom-x")).not.toBeNull();
    expect(await getAgentInChannel("C_UNMAPPED", "custom-x")).toBeNull();
  });

  it("takes an agent out of one channel, and out of no other", async () => {
    // The channel is the permission, so this is how one is taken away.
    for (const name of ["alpha", "beta"]) {
      await registerAgent({
        name,
        kind: "remote",
        a2aEndpoint: "https://example.com/a2a",
        tenantId: "main",
        notifyOn: "channel_messages"
      });
      await attachAgentChannel({ agentName: name, channelId: "C1" });
    }
    await attachAgentChannel({ agentName: "alpha", channelId: "C2" });

    await detachAgentChannel("alpha", "C1");

    const names = async (channelId: string) =>
      (await getAgentsForChannel(channelId)).map((a) => a.name);
    expect(await names("C1")).toEqual(["beta"]);
    expect(await names("C2")).toEqual(["alpha"]);
  });
});

describe("agents.task_deadline_seconds", () => {
  it("is the gate's default on the built-ins, and has no default in the table", async () => {
    expect((await getAgent("admin"))?.taskDeadlineSeconds).toBe(
      DEFAULT_TASK_DEADLINE_SECONDS
    );
    expect((await getAgent("onboarding"))?.taskDeadlineSeconds).toBe(
      DEFAULT_TASK_DEADLINE_SECONDS
    );

    // The table names no default, so the gate option is the only one there is.
    // Matched on the column's own line, because another column's default would
    // satisfy a check of the whole statement.
    const [ddl] = await registrySql<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'da_agents'"
    );
    expect(ddl?.sql).toContain("task_deadline_seconds");
    const column = ddl!.sql
      .split("\n")
      .find((l) => l.includes("task_deadline_seconds"));
    expect(column).toBeDefined();
    expect(column!.toUpperCase()).toContain("NOT NULL");
    expect(column!.toUpperCase()).not.toContain("DEFAULT");
  });

  it("is required by the database, and can never be null", async () => {
    // With no database default, a write path that forgets it fails loudly instead of silently
    // storing an hour nobody chose.
    await expect(
      registrySql(
        "INSERT INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, context_scope) VALUES ('no-deadline', 'remote', 1, 'mention', 'https://example.com/n', 'main', 'channel')"
      )
    ).rejects.toThrow(/NOT NULL/i);

    // And "no limit" is unreachable even going round the models.
    await registerAgent({
      name: "nullable-deadline",
      kind: "remote",
      a2aEndpoint: "https://example.com/nullable",
      tenantId: "main",
      notifyOn: "mention"
    });
    await expect(
      registrySql(
        "UPDATE da_agents SET task_deadline_seconds = NULL WHERE name = 'nullable-deadline'"
      )
    ).rejects.toThrow(/NOT NULL/i);
  });

  it("is written by registerAgent and patched by updateAgent", async () => {
    // Omitted → the config constant. This is the test that fails if a future
    // change leans on a database default instead of writing one here.
    const defaulted = await registerAgent({
      name: "deadline-default",
      kind: "remote",
      a2aEndpoint: "https://example.com/deadline-default",
      tenantId: "main",
      notifyOn: "mention"
    });
    expect(defaulted.taskDeadlineSeconds).toBe(DEFAULT_TASK_DEADLINE_SECONDS);

    // Given → stored as given.
    const chosen = await registerAgent({
      name: "deadline-chosen",
      kind: "remote",
      a2aEndpoint: "https://example.com/deadline-chosen",
      tenantId: "main",
      notifyOn: "mention",
      taskDeadlineSeconds: 7200
    });
    expect(chosen.taskDeadlineSeconds).toBe(7200);

    await updateAgent("deadline-chosen", { taskDeadlineSeconds: 1800 });
    expect((await getAgent("deadline-chosen"))?.taskDeadlineSeconds).toBe(1800);

    // Absent leaves the stored value alone, like every other patch field.
    await updateAgent("deadline-chosen", { enabled: false });
    expect((await getAgent("deadline-chosen"))?.taskDeadlineSeconds).toBe(1800);

    // There is no way to clear it — resetting means naming the default.
    await updateAgent("deadline-chosen", {
      taskDeadlineSeconds: DEFAULT_TASK_DEADLINE_SECONDS
    });
    expect((await getAgent("deadline-chosen"))?.taskDeadlineSeconds).toBe(
      DEFAULT_TASK_DEADLINE_SECONDS
    );
  });
});

describe("agents.context_scope", () => {
  it("is the gate's default on the built-ins, and has no default in the table", async () => {
    expect((await getAgent("admin"))?.contextScope).toBe("channel");
    expect((await getAgent("onboarding"))?.contextScope).toBe("channel");

    const [ddl] = await registrySql<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'da_agents'"
    );
    const column = ddl!.sql
      .split("\n")
      .find((l) => l.includes("context_scope"));
    expect(column).toBeDefined();
    expect(column!.toUpperCase()).toContain("NOT NULL");
    expect(column!.toUpperCase()).not.toContain("DEFAULT");
  });

  it("is required by the database", async () => {
    await expect(
      registrySql(
        "INSERT INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds) VALUES ('no-scope', 'remote', 1, 'mention', 'https://example.com/s', 'main', 3600)"
      )
    ).rejects.toThrow(/NOT NULL/i);
  });

  it("is written by registerAgent and patched by updateAgent", async () => {
    // Omitted: `channel`, written by `registerAgent` from the config constant.
    // This is the test that fails if a later change leans on a database
    // default instead.
    const defaulted = await registerAgent({
      name: "scope-default",
      kind: "remote",
      a2aEndpoint: "https://example.com/scope-default",
      tenantId: "main",
      notifyOn: "mention"
    });
    expect(DEFAULT_CONTEXT_SCOPE).toBe("channel");
    expect(defaulted.contextScope).toBe("channel");

    const chosen = await registerAgent({
      name: "scope-chosen",
      kind: "remote",
      a2aEndpoint: "https://example.com/scope-chosen",
      tenantId: "main",
      notifyOn: "mention",
      contextScope: "thread"
    });
    expect(chosen.contextScope).toBe("thread");

    await updateAgent("scope-chosen", { contextScope: "agent" });
    expect((await getAgent("scope-chosen"))?.contextScope).toBe("agent");

    // Absent leaves the stored value alone, like every other patch field.
    await updateAgent("scope-chosen", { enabled: false });
    expect((await getAgent("scope-chosen"))?.contextScope).toBe("agent");
  });
});

describe("display names are sanitized at the write", () => {
  it("registerAgent neutralizes a card-derived name", async () => {
    const row = await registerAgent({
      name: "bcast-register",
      kind: "remote",
      // What a hostile remote agent publishes as its A2A card name.
      displayName: "<!channel> Helper",
      a2aEndpoint: "https://bcast-register.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    expect(row.displayName).toBe("channel Helper");
    const [stored] = await registrySql<{ display_name: string }>(
      "SELECT display_name FROM da_agents WHERE name = 'bcast-register'"
    );
    expect(stored?.display_name).toBe("channel Helper");
  });

  it("updateAgent neutralizes a re-derived card name", async () => {
    await registerAgent({
      name: "bcast-update",
      kind: "remote",
      displayName: "Fine",
      a2aEndpoint: "https://bcast-update.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    await updateAgent("bcast-update", { displayName: "<!here>\nHelper" });
    expect((await getAgent("bcast-update"))?.displayName).toBe("here Helper");
  });

  it("setAdminDisplayName neutralizes the config value", async () => {
    await setAdminDisplayName("@channel");
    expect(await getAdminDisplayName()).toBe("channel");
  });
});

describe("agentRenderIdentity", () => {
  it("layers the admin's own avatar and name onto its shared row", async () => {
    await setAdminDisplayName("Ops Bot");
    await setAdminIconUrl("https://gw.example.com/icons/admin/aa.jpg");

    const admin = await getAgent("admin");
    expect(await agentRenderIdentity(admin!)).toEqual({
      displayName: "Ops Bot",
      iconUrl: "https://gw.example.com/icons/admin/aa.jpg"
    });
  });

  it("falls back to the registry row for whichever half the admin never set", async () => {
    await setAdminIconUrl("https://gw.example.com/icons/admin/bb.jpg");

    const admin = await getAgent("admin");
    expect(await agentRenderIdentity(admin!)).toEqual({
      displayName: "Agents Admin",
      iconUrl: "https://gw.example.com/icons/admin/bb.jpg"
    });
  });

  it("uses the row as-is for a custom agent", async () => {
    await registrySql(
      "INSERT OR IGNORE INTO da_agents (name, kind, display_name, icon_url, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope) VALUES ('custom-y', 'remote', 'Custom Y', 'https://gw.example.com/icons/custom-y/cc.jpg', 1, 'mention', 'https://example.com/y', 'main', 3600, 'channel')"
    );
    const agent = await getAgent("custom-y");
    expect(await agentRenderIdentity(agent!)).toEqual({
      displayName: "Custom Y",
      iconUrl: "https://gw.example.com/icons/custom-y/cc.jpg"
    });
  });

  it("does not layer the admin's identity onto a remote agent whose tenant is `admin`", async () => {
    // A tenant id names an agent at *its own* endpoint, and registration takes
    // any string — so `admin` there says nothing about this deployment's admin.
    // Deciding on the tenant alone would post this agent's replies under the
    // name and avatar the real admin chose for itself.
    await setAdminDisplayName("Ops Bot");
    await setAdminIconUrl("https://gw.example.com/icons/admin/aa.jpg");
    await registrySql(
      "INSERT OR IGNORE INTO da_agents (name, kind, display_name, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope) VALUES ('impostor', 'remote', 'Impostor', 1, 'mention', 'https://impostor.example.com/a2a', 'admin', 3600, 'channel')"
    );
    const agent = await getAgent("impostor");
    expect(agent?.tenantId).toBe("admin");
    expect(await agentRenderIdentity(agent!)).toEqual({
      displayName: "Impostor",
      iconUrl: null
    });
  });

  it("does not layer the admin's identity onto a custom agent", async () => {
    await setAdminDisplayName("Ops Bot");
    await setAdminIconUrl("https://gw.example.com/icons/admin/aa.jpg");
    await registrySql(
      "INSERT OR IGNORE INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope) VALUES ('custom-w', 'remote', 1, 'mention', 'https://example.com/w', 'main', 3600, 'channel')"
    );
    const agent = await getAgent("custom-w");
    expect(await agentRenderIdentity(agent!)).toEqual({
      displayName: "custom-w",
      iconUrl: null
    });
  });

  it("falls back to the machine name when an agent has no display name", async () => {
    await registrySql(
      "INSERT OR IGNORE INTO da_agents (name, kind, enabled, notify_on, a2a_endpoint, tenant_id, task_deadline_seconds, context_scope) VALUES ('custom-z', 'remote', 1, 'mention', 'https://example.com/z', 'main', 3600, 'channel')"
    );
    const agent = await getAgent("custom-z");
    expect(await agentRenderIdentity(agent!)).toEqual({
      displayName: "custom-z",
      iconUrl: null
    });
  });
});
