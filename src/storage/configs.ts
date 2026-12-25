import { hostOf } from "../a2a/endpoint.js";
import { gateOptions } from "../worker/install.js";
import { registry } from "./stub.js";
import { applySteps, sqlOf, type Sql, type TableStep } from "./tables.js";

/**
 * The gate's key/value table: the domains remote agents may live on, which core
 * reads, and what the adapter keeps about its platform, which it does not. What the
 * deployment decides is not here: that is `GateOptions`, which nothing at runtime
 * can change.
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
    this.#sql = sqlOf(storage);
  }

  /** A value that has not changed is not written again. */
  set(values: Record<string, string>): void {
    for (const [key, value] of Object.entries(values)) {
      this.#sql`INSERT INTO da_configs (key, value) VALUES (${key}, ${value})
        ON CONFLICT (key) DO UPDATE SET
          value = excluded.value,
          updated_at = unixepoch()
        WHERE value <> excluded.value`;
    }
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
    this.set({ [DOMAINS_KEY]: JSON.stringify(domains) });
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

/**
 * The adapter's keys are its own, and the prefix is what makes them so: none can
 * be one of core's, such as the domains agents are approved on.
 */
const adapterKey = (key: string) => `adapter:${key}`;

/**
 * Save what an adapter keeps about its platform, such as its users' names: text,
 * under keys of its own, which core stores and never reads. Pass everything in one
 * call, however much there is, because the registry that answers it also serves
 * every message. Idempotent, and a key left out keeps its value.
 */
export async function saveAdapterValues(
  values: Record<string, string>
): Promise<void> {
  const entries = Object.entries(values);
  if (entries.length === 0) return;
  await registry().setConfigs(
    Object.fromEntries(entries.map(([key, value]) => [adapterKey(key), value]))
  );
}

/** One of the adapter's values, or `null` for a key it never saved. */
export async function getAdapterValue(key: string): Promise<string | null> {
  return registry().getConfig(adapterKey(key));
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

/**
 * The domains remote agents may live on. Empty when none was approved, which
 * approves no remote agent (`validateRemoteEndpoint`).
 */
export async function getAllowedRemoteAgentDomains(): Promise<string[]> {
  return parseDomains(await registry().getConfig(DOMAINS_KEY));
}

export async function setAllowedRemoteAgentDomains(
  domains: string[]
): Promise<void> {
  await registry().setConfigs({ [DOMAINS_KEY]: JSON.stringify(domains) });
}
