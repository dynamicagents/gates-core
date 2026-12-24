import { abortAllDurableObjects } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { BUILTIN_AGENTS } from "../../test/helpers/builtins.js";
import { choiceForm } from "../../test/helpers/hitl.js";
import type { BuiltinAgent } from "../contract/adapter.js";
import {
  __resetGateForTests,
  installTestAdapter,
  registrySql,
  useStorageReset
} from "../testing/index.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  getPendingAgentTasksWithDeadlinesByEventId
} from "./agent-tasks.js";
import {
  attachAgentChannel,
  getAgent,
  getAgentChannels,
  listAgents,
  registerAgent,
  unregisterAgent,
  updateAgent
} from "./agents.js";
import { createHitlForm, getHitlForm, saveHitlDraft } from "./hitl-forms.js";

useStorageReset();

/** Deploy a gate whose adapter declares `agents`: a deploy restarts the object. */
async function deploy(agents?: readonly BuiltinAgent[]): Promise<void> {
  await abortAllDurableObjects();
  __resetGateForTests();
  installTestAdapter(agents ? { builtins: { agents } } : {});
}

const [ADMIN, ONBOARDING] = BUILTIN_AGENTS;

const REMOTE = {
  name: "alpha",
  kind: "remote",
  a2aEndpoint: "https://agent.example.com/a2a",
  tenantId: "main",
  notifyOn: "mention"
} as const;

describe("the built-ins an adapter declares", () => {
  it("get their rows as the registry starts, and no second one later", async () => {
    await deploy([ADMIN]);
    expect((await listAgents()).map(({ name }) => name)).toEqual(["admin"]);

    await deploy([ADMIN, ONBOARDING]);
    expect((await listAgents()).map(({ name }) => name).sort()).toEqual([
      "admin",
      "onboarding"
    ]);
  });

  it("take a changed name and wake rule, and keep what the registry decided", async () => {
    await deploy([ADMIN]);
    await updateAgent("admin", { enabled: false, taskDeadlineSeconds: 60 });

    await deploy([
      { name: "admin", displayName: "Operations", notifyOn: "mention" }
    ]);
    expect(await getAgent("admin")).toMatchObject({
      displayName: "Operations",
      notifyOn: "mention",
      enabled: false,
      taskDeadlineSeconds: 60
    });
  });

  it("are not written again when nothing about them changed", async () => {
    await deploy([ADMIN]);
    await registrySql("UPDATE da_agents SET updated_at = 1");

    await deploy([ADMIN]);
    expect((await getAgent("admin"))?.updatedAt).toBe(1);
  });

  it("never take over a remote agent registered under the same name", async () => {
    await deploy();
    const remote = await registerAgent({ ...REMOTE, name: "onboarding" });

    await deploy([ONBOARDING]);
    expect(await getAgent("onboarding")).toEqual(remote);
  });

  it("have their display names sanitized, as every stored name is", async () => {
    await deploy([{ ...ADMIN, displayName: "<!channel> Admin" }]);
    expect((await getAgent("admin"))?.displayName).toBe("channel Admin");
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
      "da_hitl_forms"
    ]);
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
    expect(await getAgentChannels("alpha")).toEqual([]);
    expect(await getAgentTaskByToken("tok-alpha")).toBeNull();
    expect(await getHitlForm("req-alpha")).toBeNull();
    expect(await getAgent("beta")).not.toBeNull();
    expect(await getAgentChannels("beta")).toEqual(["C1"]);
    expect(await getAgentTaskByToken("tok-beta")).not.toBeNull();
    expect(await getHitlForm("req-beta")).not.toBeNull();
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
 * An adapter reads these rows, and its Workflows cache agents and tasks as step
 * outputs, which a deploy replays under the new code: a renamed, missing or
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

  it("a task's, with its deadline beside it", async () => {
    await deploy();
    await registerAgent(REMOTE);
    await createAgentTask(task("alpha", "tok-alpha"));
    expect(
      await getPendingAgentTasksWithDeadlinesByEventId("Ev1")
    ).toStrictEqual([
      {
        task: {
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
          cancelRequested: 0,
          lastError: null,
          receivedMessageIds: null,
          createdAt: SECONDS,
          completedAt: null
        },
        deadlineSeconds: 3600
      }
    ]);
  });

  it("a prompt's", async () => {
    await deploy();
    await registerAgent(REMOTE);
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
