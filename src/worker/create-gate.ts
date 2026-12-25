import { JWKS_PATH } from "@dynamicagents/g2a-protocol";
import { getPublicJwks } from "../auth/outbound.js";
import type { GateAdapter } from "../contract/adapter.js";
import type { GateBuiltins } from "../contract/builtins.js";
import type { GateEnv } from "../contract/env.js";
import type { GateOptions } from "../contract/options.js";
import { handleAgentCallback } from "../notifications/callback.js";
import { NOTIFICATIONS_PATH } from "../notifications/path.js";
import { installGate } from "./install.js";

/** What a deploying gate hands core: its adapter, options and optional built-ins. */
export interface GateConfig<Env extends GateEnv = GateEnv> {
  adapter: GateAdapter<Env>;
  options: GateOptions;
  builtins?: GateBuiltins<Env>;
}

/** The installed gate: the handlers the Worker's entry module exports. */
export interface Gate<Env extends GateEnv = GateEnv> {
  /**
   * Serve everything the gate is called on: core's routes (its public JWKS and
   * the push callback every agent reports to), the built-in agents' own, then the
   * platform's, and a 404 for the rest. An entry module with routes of its own
   * serves them first.
   */
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  /**
   * The cron handler: the adapter's own scheduled work, if it has any. Core has
   * none, since the registry's alarm settles what falls due.
   */
  scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void>;
}

/**
 * Install the gate for this isolate and return its handlers. Call it once, at
 * the top level of the Worker's entry module, so Workflow and Durable Object
 * isolates, which load the same module, install it too.
 *
 * Throws a `GateSetupError` for an adapter built against another contract
 * version, an option core or the adapter refuses, or a second call.
 */
export function createGate<Env extends GateEnv>(
  config: GateConfig<Env>
): Gate<Env> {
  installGate(config);
  const { adapter, builtins } = config;

  return {
    async fetch(request, env, ctx) {
      const { pathname } = new URL(request.url);

      // Public JWKS: the gate's Ed25519 signing public key. Remote agents
      // fetch this to verify the gate-identity JWT on each request. Only
      // public key material is ever exposed; no secret is shared.
      if (request.method === "GET" && pathname === JWKS_PATH) {
        return Response.json(getPublicJwks(), {
          headers: { "cache-control": "public, max-age=3600" }
        });
      }

      // Agent push-notification callback: every agent, remote or built-in,
      // POSTs its A2A Task snapshots here. The handler authenticates the caller
      // against its pinned card key and per-task token before delivering.
      if (request.method === "POST" && pathname === NOTIFICATIONS_PATH) {
        return handleAgentCallback(request);
      }

      // The built-ins' own A2A endpoint. Dispatch normally reaches it
      // in-process; it is public because a card has to be, and the
      // gate's token, minted for that tenant, is what guards it.
      return (
        (await builtins?.routes(request, env)) ??
        (await adapter.routes?.(request, env, ctx)) ??
        new Response("Not found", { status: 404 })
      );
    },

    async scheduled(controller, env) {
      await adapter.scheduled?.(controller, env);
    }
  };
}
