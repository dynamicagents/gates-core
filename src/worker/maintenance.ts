import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { GateEnv } from "../contract/env.js";
import { expireHitlRequests } from "../hitl/lifecycle.js";
import { sweepStaleAgentTasks } from "../storage/agent-tasks.js";

/** The Maintenance Workflow takes no params: everything it does is read from storage. */
export type MaintenanceWorkflowPayload = Record<string, never>;

/**
 * Core's nightly sweep, started by the gate's `scheduled`. The deploying
 * Worker re-exports it from its entry module under this class name, which its
 * wrangler config binds as `MAINTENANCE_WORKFLOW`.
 *
 * Step names and their outputs are what an in-flight instance replays from,
 * so they do not change.
 */
export class MaintenanceWorkflow extends WorkflowEntrypoint<
  GateEnv,
  MaintenanceWorkflowPayload
> {
  async run(
    event: WorkflowEvent<MaintenanceWorkflowPayload>,
    step: WorkflowStep
  ) {
    try {
      // Drop stale task rows. The channel's deadline backstop already settles
      // tasks that never called back, so these rows are pure correlation
      // records: sweep old ones so the table stays bounded.
      await step.do("sweep-agent-tasks", () => sweepStaleAgentTasks());

      // Expire human-in-the-loop prompts past their TTL (update the prompt and
      // signal the task), then sweep old resolved rows.
      await step.do("expire-hitl-requests", () => expireHitlRequests());
    } catch (err) {
      console.error("[maintenance] workflow run failed", {
        instanceId: event.instanceId,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined
      });
      throw err;
    }
  }
}
