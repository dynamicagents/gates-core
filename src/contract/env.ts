/**
 * The Worker `env` slice core reads, declared structurally.
 *
 * A published package cannot name the ambient `Env` that `wrangler types`
 * generates in the deploying gate, so core never does. The gate's
 * generated `Env` satisfies this slice with no cast.
 *
 * Only what core itself reads is here. The built-in agents' signing key and a
 * channel's own credentials are the adapter's to read from the `env` core
 * passes it, so this slice never grows a channel's secrets.
 */
export interface GateEnv {
  /** The registry: agents, tasks, prompts, configuration. */
  DB: D1Database;
  /**
   * The gate's Ed25519 private JWK, as JSON. Signs every token core
   * mints toward an agent; its public half is what the JWKS route serves.
   *
   * The one name that keeps the older "gatekeeper" spelling. It is a live
   * secret in every deploying gate, and secrets are write-only, so a rename
   * cannot carry the stored key over: it would be a key rotation, which is a
   * rollout of its own rather than part of a terminology change.
   */
  GATEKEEPER_JWT_PRIVATE_KEY: string;
  /**
   * Core's nightly sweep: expires human-in-the-loop prompts past their TTL and
   * drops old task rows. Bound to the `MaintenanceWorkflow` the gate returns,
   * which the entry module re-exports under that class name.
   */
  MAINTENANCE_WORKFLOW: Workflow;
}
