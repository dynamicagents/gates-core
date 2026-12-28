import type { RemoteIdentity } from "@dynamicagents/g2a-protocol";
import type { JWK } from "jose";
import type { ChannelRef } from "./conversation.js";
import type { GateEnv } from "./env.js";
import type { ContextScope } from "./options.js";

/** The required built-in, which core confines to the admin channel. */
export const ADMIN_AGENT_NAME = "admin";

/** One of the gate's own agents, as its row in the agent registry is written. */
export interface BuiltinAgent {
  /**
   * Named once for two things that must be equal: the name of its row, which
   * routing wakes it by, and that row's tenant id, which dispatch maps to an
   * identity through {@link GateBuiltins.identityFor}. A row whose tenant id
   * differs from its name is never woken as a built-in. Lowercase.
   *
   * The name `admin` is reserved by core itself: a built-in so named is
   * dispatched and woken only in the admin channel, and that is the only
   * built-in core guards that way. A built-in holding admin powers under any
   * other name gets no such check and wakes in direct conversations, so it must
   * be called `admin`.
   */
  name: string;
  /** The name it shows until it is given one of its own (`updateAgent`). */
  displayName: string;
  /**
   * Which of its messages share one session, written to its row when the row is
   * created. Without one it gets the gate's `defaultContextScope`.
   *
   * For a built-in that is made for one scope, such as a DM agent whose
   * conversation is the whole channel: under a gate's default of `thread` it
   * would start afresh at every new message.
   */
  contextScope?: ContextScope;
}

/**
 * The gate's own agents, hosted in the deploying Worker and called exactly
 * as a remote agent is: a signed token, the same push callback, only handed
 * over in-process. Every gate hosts Agents Admin. Additional built-ins are
 * optional.
 *
 * Core decides an agent row is a built-in from its `kind` alone, before it
 * consults anything here, so a remote row whose tenant names a built-in is
 * never routed into one.
 */
export interface GateBuiltins<Env extends GateEnv = GateEnv> {
  /** Includes Agents Admin (`admin`) exactly once. Any DM agents are optional. */
  agents: readonly BuiltinAgent[];
  /**
   * The identity a built-in tenant is called as in this channel, or `null`
   * when the host names no instance of it. Core has already applied the
   * admin-channel check for the admin tenant; this maps the rest.
   */
  identityFor(tenant: string, ref: ChannelRef): Promise<RemoteIdentity | null>;
  /** The built-ins' A2A endpoint under the gate's own origin. */
  endpoint(issuer: string): string;
  /** Hands a request to the built-ins in-process instead of over the network. */
  transport(env: Env): typeof fetch;
  /**
   * The public key the built-ins sign their push callbacks with, and where it
   * is published, so core verifies a built-in callback like any other.
   */
  callbackKey(env: Env, origin: string): { jku: string; kid: string; jwk: JWK };
  /** Serves the built-ins' own routes, or `null` for a request that is not one. */
  routes(request: Request, env: Env): Promise<Response | null>;
}
