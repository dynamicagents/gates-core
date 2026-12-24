import { hostOf } from "../a2a/endpoint.js";
import { gateOptions } from "../worker/install.js";
import { registry } from "./stub.js";
import { applySteps, camelSqlOf, type Sql, type TableStep } from "./tables.js";

/**
 * The deployment's key/value configuration store, in one scope because there is
 * one deployment: a Worker is bound to a single platform workspace for good. It
 * holds the public URL and the approved agent domains.
 *
 * Core owns the generic keys. An adapter package keeps its own keys (Slack's
 * team anchor, `slack_team_id`) in the same table through {@link getConfig} /
 * {@link setConfig}, under names that do not collide with these.
 */

const STEPS: readonly TableStep[] = [
  (sql) => {
    // A key that is not set has no row, so `value` is never null.
    sql`CREATE TABLE da_configs (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`;
  }
];

/** The configuration table, inside the registry. */
export class Configs {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "da_configs", STEPS);
    this.#sql = camelSqlOf(storage);
  }

  set(key: string, value: string): void {
    this.#sql`INSERT INTO da_configs (key, value) VALUES (${key}, ${value})
      ON CONFLICT (key) DO UPDATE SET
        value = excluded.value,
        updated_at = unixepoch()`;
  }

  get(key: string): string | null {
    const rows = this.#sql<{ value: string }>`
      SELECT value FROM da_configs WHERE key = ${key}`;
    return rows[0]?.value ?? null;
  }

  // The approved domains are one value, changed here rather than read and
  // written by the caller, so two changes made at once both land.

  approveAgentDomain(domain: string): string[] {
    const domains = parseDomains(this.get(DOMAINS_KEY));
    if (domains.includes(domain)) return domains;
    return this.#setDomains([...domains, domain]);
  }

  withdrawAgentDomain(domain: string): string[] {
    const domains = parseDomains(this.get(DOMAINS_KEY));
    // By host, so an entry stored in another spelling comes off too.
    return this.#setDomains(domains.filter((d) => hostOf(d) !== domain));
  }

  #setDomains(domains: string[]): string[] {
    this.set(DOMAINS_KEY, JSON.stringify(domains));
    return domains;
  }
}

/** The stored list of approved domains; anything unreadable approves nothing. */
function parseDomains(raw: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * JSON array of the domains remote agents may live on, each covering its
 * subdomains. Absent or empty, no remote agent is approved. Changed through
 * `approveAgentDomain` / `withdrawAgentDomain` (`./agents`).
 */
const DOMAINS_KEY = "remote_agent_allowed_domains";

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/**
 * Upsert a config value.
 * Calling this on a system key from outside internal code is intentional only
 * for deliberate operator overrides (e.g. resetting the team anchor after an
 * intentional Slack-workspace migration).
 */
export async function setConfig(key: string, value: string): Promise<void> {
  await registry().setConfig(key, value);
}

/**
 * Read a config value.
 * Returns `null` when the row does not exist (absence = unset).
 */
export async function getConfig(key: string): Promise<string | null> {
  return registry().getConfig(key);
}

/**
 * Whether `channelId` is the admin channel — the question behind every
 * admin-channel check, in one place so there is one answer.
 *
 * The admin tools have no permission check of their own: being able to post in
 * this channel is the permission (see the admin agent's tools). So this
 * decides who administers every agent, and it is deliberately an equality test
 * against the id the deployment configures (`GateOptions.adminChannelId`) and
 * nothing else: no name matching, no prefix. It is not stored, so nothing at
 * runtime can move the admin channel.
 */
export function isAdminChannel(channelId: string): boolean {
  return channelId === gateOptions().adminChannelId;
}

// ---------------------------------------------------------------------------
// Operator config helpers
// ---------------------------------------------------------------------------

/**
 * Read the list of approved remote agent domains. Returns an empty array if not
 * configured (which means no remote agents are approved — deny-all semantics
 * enforced in `validateRemoteEndpoint`).
 */
export async function getAllowedRemoteAgentDomains(): Promise<string[]> {
  return parseDomains(await getConfig(DOMAINS_KEY));
}

export async function setAllowedRemoteAgentDomains(
  domains: string[]
): Promise<void> {
  return setConfig(DOMAINS_KEY, JSON.stringify(domains));
}
