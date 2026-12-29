import { abortAllDurableObjects } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import {
  ADMIN_AGENT as ADMIN,
  ONBOARDING_AGENT as ONBOARDING
} from "../../test/helpers/builtins.js";
import {
  __resetGateForTests,
  choiceForm,
  registrySql,
  TEST_GATE_OPTIONS,
  useStorageReset
} from "../testing/index.js";
import { installTestAdapter } from "../../test/helpers/adapter.js";
import type { BuiltinAgent } from "../contract/builtins.js";
import { createAgentTask, getAgentTaskByToken } from "./agent-tasks.js";
import {
  agentRenderIdentity,
  attachAgentChannel,
  getAgent,
  listChannelsForAgents,
  listAgents,
  registerAgent,
  unregisterAgent,
  updateAgent
} from "./agents.js";
import { createHitlForm, getHitlForm, saveHitlDraft } from "./hitl-forms.js";

useStorageReset();

/** Deploy a gate with these built-ins. A deploy restarts the registry object. */
async function deploy(
  agents: readonly BuiltinAgent[] = [ADMIN]
): Promise<void> {
  await abortAllDurableObjects();
  __resetGateForTests();
  installTestAdapter({ builtins: { agents } });
}

const REMOTE = {
  name: "alpha",
  kind: "remote",
  a2aEndpoint: "https://agent.example.com/a2a",
  tenantId: "main",
  notifyOn: "mention"
} as const;

describe("the built-ins a gate declares", () => {
  it("get their rows as the registry starts, and no second one later", async () => {
    await deploy([ADMIN]);
    expect((await listAgents()).map(({ name }) => name)).toEqual(["admin"]);

    await deploy([ADMIN, ONBOARDING]);
    expect((await listAgents()).map(({ name }) => name).sort()).toEqual([
      "admin",
      "onboarding"
    ]);
  });

  it("keep what the registry decided when they are declared again", async () => {
    await deploy([ADMIN]);
    expect(await getAgent("admin")).toMatchObject({ notifyOn: "mention" });
    const decided = {
      displayName: "Ops",
      notifyOn: "channel_messages",
      enabled: false,
      taskDeadlineSeconds: 60
    } as const;
    await updateAgent("admin", decided);

    await deploy([{ name: "admin", displayName: "Operations" }]);
    expect(await getAgent("admin")).toMatchObject(decided);
  });

  it("start with the context scope they declare, or the gate's default", async () => {
    // The default these specs install with, so the row below can only be its own.
    expect(TEST_GATE_OPTIONS.defaultContextScope).toBe("channel");
    await deploy([ADMIN, { ...ONBOARDING, contextScope: "thread" }]);

    expect((await getAgent("admin"))?.contextScope).toBe("channel");
    expect((await getAgent("onboarding"))?.contextScope).toBe("thread");
  });

  it("keep the context scope of a row that already exists", async () => {
    await deploy([ADMIN, ONBOARDING]);
    expect((await getAgent("onboarding"))?.contextScope).toBe("channel");

    await deploy([ADMIN, { ...ONBOARDING, contextScope: "thread" }]);
    expect((await getAgent("onboarding"))?.contextScope).toBe("channel");
  });

  it("never take over a remote agent registered under the same name", async () => {
    await deploy();
    const remote = await registerAgent({ ...REMOTE, name: "onboarding" });

    await deploy([ADMIN, ONBOARDING]);
    expect(await getAgent("onboarding")).toEqual(remote);
  });

  it("go by a changed declared name, unless they chose one", async () => {
    const shown = async () =>
      agentRenderIdentity((await getAgent("admin"))!).displayName;

    await deploy([ADMIN]);
    expect(await shown()).toBe(ADMIN.displayName);
    await deploy([{ ...ADMIN, displayName: "Operations" }]);
    expect(await shown()).toBe("Operations");

    await updateAgent("admin", { displayName: "Ops" });
    await deploy([ADMIN]);
    expect(await shown()).toBe("Ops");
  });
});

describe("the registry's table owners", () => {
  it("are each named for their main table, as live objects recorded them", async () => {
    await deploy();
    await listAgents();
    const owners = await registrySql<{ owner: string }>(
      "SELECT owner FROM da_schema ORDER BY owner"
    );
    expect(owners.map(({ owner }) => owner)).toEqual([
      "da_agent_tasks",
      "da_agents",
      "da_channels",
      "da_configs",
      "da_hitl_forms",
      "da_stops",
      "da_working_messages"
    ]);
  });
});

// Written out rather than read from the row types: a deployment that moves its
// data in from elsewhere copies it column by column, so a renamed or dropped one
// breaks that copy without failing anything here.
describe("the registry's tables", () => {
  const TIMES = ["created_at", "updated_at"];
  const TABLES: Record<string, string[]> = {
    da_channels: ["channel_id", "name", ...TIMES],
    da_agents: [
      "name",
      "kind",
      "display_name",
      "icon_url",
      "a2a_endpoint",
      "tenant_id",
      "card_signing_jku",
      "card_signing_kid",
      "enabled",
      "notify_on",
      "task_deadline_seconds",
      "context_scope",
      ...TIMES
    ],
    da_agent_channels: ["channel_id", "agent_name", "created_at"],
    da_agent_tasks: [
      "token",
      "task_id",
      "agent_name",
      "channel_id",
      "message_id",
      "reply_thread_id",
      "thread_key",
      "event_id",
      "started_by",
      "context_id",
      "status",
      "last_error",
      "error_due_at",
      "deadline_seconds",
      "expires_at",
      "budget_left",
      "received_message_ids",
      "created_at",
      "completed_at"
    ],
    da_task_update_deliveries: [
      "token",
      "message_id",
      "lease_id",
      "lease_until"
    ],
    da_hitl_forms: [
      "request_id",
      "token",
      "task_id",
      "context_id",
      "agent_name",
      "channel_id",
      "reply_thread_id",
      "prompt_message_id",
      "prompt_claimed_at",
      "request_json",
      "status",
      "answered_by",
      "answers_json",
      "drafts_json",
      "created_at",
      "deadline_at",
      "answered_at",
      "platform_ref"
    ],
    da_working_messages: ["channel_id", "message_id", "shown_at", "check_at"],
    da_stops: ["channel_id", "message_id", "stopped_at"],
    da_stop_workflow_tasks: ["instance_id", "tasks_json", "stopped_at"],
    da_configs: ["key", "value", ...TIMES],
    da_schema: ["owner", "version"]
  };

  it("are these, with these columns", async () => {
    await deploy();
    await listAgents();

    const tables = await registrySql<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'da_*'"
    );
    const columns: Record<string, string[]> = {};
    for (const { name } of tables) {
      const rows = await registrySql<{ name: string }>(
        "SELECT name FROM pragma_table_info(?)",
        name
      );
      columns[name] = rows.map((column) => column.name);
    }
    expect(columns).toEqual(TABLES);
  });
});

describe("unregistering an agent", () => {
  it("deletes what references it, and nothing of another agent's", async () => {
    await deploy();
    for (const name of ["alpha", "beta"]) {
      await registerAgent({ ...REMOTE, name });
      await attachAgentChannel({ agentName: name, channelId: "C1" });
      await createAgentTask(task(name, `tok-${name}`));
      await createHitlForm(form(name, `req-${name}`));
    }

    await unregisterAgent("alpha");

    expect(await getAgent("alpha")).toBeNull();
    expect(await getAgentTaskByToken("tok-alpha")).toBeNull();
    expect(await getHitlForm("req-alpha")).toBeNull();
    expect(await getAgent("beta")).not.toBeNull();
    expect(await listChannelsForAgents(["alpha", "beta"])).toEqual([
      { agentName: "beta", channelId: "C1" }
    ]);
    expect(await getAgentTaskByToken("tok-beta")).not.toBeNull();
    expect(await getHitlForm("req-beta")).not.toBeNull();
  });

  it("refuses a built-in, and leaves all of it", async () => {
    await deploy([ADMIN, ONBOARDING]);
    for (const { name } of [ADMIN, ONBOARDING]) {
      await updateAgent(name, { displayName: "Ops", enabled: false });
      await attachAgentChannel({ agentName: name, channelId: "C1" });
      await createAgentTask(task(name, `tok-${name}`));
      const before = await getAgent(name);

      await expect(unregisterAgent(name)).rejects.toThrow(
        `"${name}" is a built-in agent`
      );

      expect(await getAgent(name)).toEqual(before);
      expect(await listChannelsForAgents([name])).toEqual([
        { agentName: name, channelId: "C1" }
      ]);
      expect(await getAgentTaskByToken(`tok-${name}`)).not.toBeNull();
    }
  });

  it("deletes a remote agent that holds a built-in's name", async () => {
    await deploy();
    await registerAgent({ ...REMOTE, name: "onboarding" });
    await deploy([ADMIN, ONBOARDING]);

    await unregisterAgent("onboarding");

    expect(await getAgent("onboarding")).toBeNull();
  });
});

function task(agentName: string, token: string) {
  return {
    token,
    taskId: "task-1",
    agentName,
    channelId: "C1",
    messageId: "1700.1",
    replyThreadId: null,
    threadKey: "1700.1",
    eventId: "Ev1",
    startedBy: "U1",
    contextId: "ctx-1"
  };
}

function form(agentName: string, requestId: string) {
  return {
    requestId,
    token: `tok-${agentName}`,
    taskId: "task-1",
    contextId: "ctx-1",
    agentName,
    channelId: "C1",
    replyThreadId: null,
    request: choiceForm(requestId),
    deadlineAt: 2_000_000_000
  };
}

/**
 * An adapter reads these rows, and core's Workflows take agents and tasks as
 * params and cache them as step outputs, which a deploy replays under the new code: a renamed, missing or
 * retyped property breaks an instance in flight. Written out as literals, so a
 * change here is deliberate.
 */
describe("row shapes", () => {
  const SECONDS = expect.any(Number) as number;

  it("an agent's", async () => {
    await deploy();
    await registerAgent(REMOTE);
    expect(await getAgent("alpha")).toStrictEqual({
      name: "alpha",
      kind: "remote",
      displayName: null,
      iconUrl: null,
      a2aEndpoint: "https://agent.example.com/a2a",
      tenantId: "main",
      cardSigningJku: null,
      cardSigningKid: null,
      enabled: true,
      notifyOn: "mention",
      taskDeadlineSeconds: 3600,
      contextScope: "channel",
      createdAt: SECONDS,
      updatedAt: SECONDS
    });
  });

  it("a task's", async () => {
    await deploy();
    await registerAgent(REMOTE);
    await createAgentTask(task("alpha", "tok-alpha"));
    expect(await getAgentTaskByToken("tok-alpha")).toStrictEqual({
      token: "tok-alpha",
      taskId: "task-1",
      agentName: "alpha",
      channelId: "C1",
      messageId: "1700.1",
      replyThreadId: null,
      threadKey: "1700.1",
      eventId: "Ev1",
      startedBy: "U1",
      contextId: "ctx-1",
      status: "pending",
      lastError: null,
      deadlineSeconds: 3600,
      expiresAt: SECONDS,
      receivedMessageIds: null,
      createdAt: SECONDS,
      completedAt: null
    });
  });

  it("a prompt's", async () => {
    await deploy();
    await registerAgent(REMOTE);
    await createAgentTask(task("alpha", "tok-alpha"));
    await createHitlForm(form("alpha", "req-1"));
    await saveHitlDraft("req-1", "U1", { page: 1, answers: {} });
    expect(await getHitlForm("req-1")).toStrictEqual({
      requestId: "req-1",
      token: "tok-alpha",
      taskId: "task-1",
      contextId: "ctx-1",
      agentName: "alpha",
      channelId: "C1",
      replyThreadId: null,
      promptMessageId: null,
      promptClaimedAt: SECONDS,
      requestJson: choiceForm("req-1"),
      status: "awaiting",
      answeredBy: null,
      answersJson: null,
      draftsJson: { U1: { page: 1, answers: {} } },
      createdAt: SECONDS,
      deadlineAt: 2_000_000_000,
      answeredAt: null
    });
  });
});
