import type { GateRegistry } from "../storage/registry.js";

/**
 * The Worker `env` slice core reads, declared structurally.
 *
 * A published package cannot name the ambient `Env` that `wrangler types`
 * generates in the deploying gate, so core never does. The gate's
 * generated `Env` satisfies this slice with no cast.
 *
 * Only what core itself reads is here. The built-in agents' signing key and a
 * platform's own credentials are the adapter's to read from the `env` core
 * passes it, so this slice never grows a platform's secrets.
 */
export interface GateEnv {
  /**
   * The registry: agents, tasks, prompts, configuration. Bound to the
   * `GateRegistry` that `./worker` exports, which the entry module re-exports
   * under that class name.
   */
  GATE_REGISTRY: DurableObjectNamespace<GateRegistry>;
  /**
   * The gate's Ed25519 private JWK, as JSON. Signs every token core
   * mints toward an agent; its public half is what the JWKS route serves.
   */
  GATE_JWT_PRIVATE_KEY: string;
  /**
   * Core's nightly sweep: expires human-in-the-loop prompts past their TTL and
   * drops old task rows. Bound to the `MaintenanceWorkflow` the gate returns,
   * which the entry module re-exports under that class name.
   */
  MAINTENANCE_WORKFLOW: Workflow;
}
