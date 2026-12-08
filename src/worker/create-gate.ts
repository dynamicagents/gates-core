import { JWKS_PATH } from "@dynamicagents/g2a-protocol";
import { getPublicJwks } from "../auth/outbound.js";
import type { ChannelAdapter } from "../contract/channel.js";
import type { GateEnv } from "../contract/env.js";
import type { GateOptions } from "../contract/options.js";
import { handleRemoteAgentNotification } from "../notifications/remote.js";
import { NOTIFICATIONS_PATH } from "../notifications/path.js";
import { installGate } from "./install.js";
import { MaintenanceWorkflow } from "./maintenance.js";

/** What a deploying gatekeeper hands core: its channel and its timing policy. */
export interface GateConfig<Env extends GateEnv = GateEnv> {
  channel: ChannelAdapter<Env>;
  options: GateOptions;
}

/** The installed gate: what the Worker entry module wires into its handlers. */
export interface Gate<Env extends GateEnv = GateEnv> {
  /**
   * Serve core's routes: the gatekeeper's public JWKS, the push callback every
   * agent reports to, and the channel's built-in agents' own routes. Returns
   * `null` for any other request, which is the entry module's (the channel's
   * ingress, a 404).
   */
  handle(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response | null>;
  /**
   * The cron handler: runs the channel's own scheduled work, then starts core's
   * Maintenance Workflow. Each is logged and contained on failure, so one never
   * stops the other, and a failed run is retried by the next tick.
   */
  scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void>;
  /**
   * Core's Maintenance Workflow class, for the entry module to re-export under
   * this exact name: the runtime resolves a Workflow's `class_name` from the
   * entry module's exports.
   */
  MaintenanceWorkflow: typeof MaintenanceWorkflow;
}

/**
 * Install the gate for this isolate and return its handlers. Call it once, at
 * the top level of the Worker's entry module, so Workflow and Durable Object
 * isolates, which load the same module, install it too.
 *
 * Throws a `GateSetupError` for a channel built against another contract
 * version, an invalid option, or a second call.
 */
export function createGate<Env extends GateEnv>(
  config: GateConfig<Env>
): Gate<Env> {
  installGate(config.channel, config.options);
  const { channel } = config;

  return {
    async handle(request, env) {
      const url = new URL(request.url);

      // Public JWKS: the gatekeeper's Ed25519 signing public key. Remote agents
      // fetch this to verify the gatekeeper-identity JWT on each request. Only
      // public key material is ever exposed; no secret is shared.
      if (request.method === "GET" && url.pathname === JWKS_PATH) {
        return Response.json(getPublicJwks(), {
          headers: { "cache-control": "public, max-age=3600" }
        });
      }

      // Agent push-notification callback: every agent, remote or built-in,
      // POSTs its A2A Task snapshots here. The handler authenticates the caller
      // against its pinned card key and per-task token before delivering.
      if (request.method === "POST" && url.pathname === NOTIFICATIONS_PATH) {
        return handleRemoteAgentNotification(request);
      }

      // The built-ins' own A2A endpoint. Dispatch normally reaches it
      // in-process; it is public because a card has to be, and the
      // gatekeeper's token, minted for that tenant, is what guards it.
      if (channel.builtins) {
        return channel.builtins.routes(request, env);
      }
      return null;
    },

    async scheduled(controller, env) {
      if (channel.scheduled) {
        try {
          await channel.scheduled(controller, env);
        } catch (err) {
          console.error(`Channel "${channel.name}" scheduled work failed`, err);
        }
      }
      try {
        const instance = await env.MAINTENANCE_WORKFLOW.create({});
        console.log("Maintenance workflow triggered", { id: instance.id });
      } catch (err) {
        console.error("Maintenance failed", err);
      }
    },

    MaintenanceWorkflow
  };
}
