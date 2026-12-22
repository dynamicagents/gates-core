import { describe, it, expect, afterEach, vi } from "vitest";
import {
  createExecutionContext,
  createScheduledController,
  introspectWorkflow
} from "cloudflare:test";
import { testEnv as env } from "./helpers/env.js";
import { useStorageReset } from "./helpers/storage.js";
import {
  createAgentTask,
  getAgentTaskByToken,
  registerAgent
} from "../src/storage/index.js";
import {
  TEST_GATE_OPTIONS,
  testChannel,
  type TestChannelOptions
} from "../src/testing/index.js";
import {
  MaintenanceWorkflow,
  createGate,
  type Gate
} from "../src/worker/index.js";

/**
 * The gate's cron: the channel's own scheduled work, then core's Maintenance
 * Workflow, each contained so one failing never stops the other.
 */

useStorageReset();

function gateWith(options: TestChannelOptions = {}): Gate {
  return createGate({
    channel: testChannel(options),
    options: TEST_GATE_OPTIONS
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("scheduled", () => {
  it("creates a Maintenance Workflow instance that sweeps old task rows", async () => {
    const gate = gateWith();
    await registerAgent({
      name: "alpha",
      kind: "remote",
      a2aEndpoint: "https://agent.example.com/a2a",
      tenantId: "main",
      notifyOn: "mention"
    });
    await createAgentTask({
      token: "tok-old",
      taskId: "task-1",
      agentName: "alpha",
      channelId: "C1",
      messageId: "1.1",
      replyThreadId: null,
      threadKey: "1.1",
      eventId: "Ev-old",
      startedBy: "U1",
      contextId: "ctx-1"
    });
    await env.DB.prepare(
      "UPDATE agent_tasks SET created_at = 0 WHERE token = 'tok-old'"
    ).run();
    await using introspector = await introspectWorkflow(
      env.MAINTENANCE_WORKFLOW
    );

    await gate.scheduled(
      createScheduledController(),
      env,
      createExecutionContext()
    );

    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    await instances[0].waitForStatus("complete");
    expect(await getAgentTaskByToken("tok-old")).toBeNull();
  });

  it("runs the channel's own cron first, then starts Maintenance", async () => {
    const order: string[] = [];
    const gate = gateWith({
      scheduled: async () => {
        order.push("channel");
      }
    });
    vi.spyOn(env.MAINTENANCE_WORKFLOW, "create").mockImplementation(
      async () => {
        order.push("maintenance");
        return { id: "maintenance-1" } as WorkflowInstance;
      }
    );

    await gate.scheduled(
      createScheduledController(),
      env,
      createExecutionContext()
    );

    expect(order).toEqual(["channel", "maintenance"]);
  });

  it("still starts Maintenance when the channel's cron throws", async () => {
    const gate = gateWith({
      scheduled: async () => {
        throw new Error("directory unreachable");
      }
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const create = vi
      .spyOn(env.MAINTENANCE_WORKFLOW, "create")
      .mockResolvedValue({ id: "maintenance-1" } as WorkflowInstance);

    await gate.scheduled(
      createScheduledController(),
      env,
      createExecutionContext()
    );

    expect(create).toHaveBeenCalledWith({});
    expect(error).toHaveBeenCalled();
  });

  it("logs a Maintenance start that fails rather than throwing", async () => {
    const gate = gateWith();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.MAINTENANCE_WORKFLOW, "create").mockRejectedValue(
      new Error("workflows unavailable")
    );

    await expect(
      gate.scheduled(createScheduledController(), env, createExecutionContext())
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith("Maintenance failed", expect.any(Error));
  });

  it("hands the entry module the Maintenance Workflow class to re-export", () => {
    expect(gateWith().MaintenanceWorkflow).toBe(MaintenanceWorkflow);
  });
});
