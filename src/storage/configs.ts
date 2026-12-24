import { hostOf } from "../a2a/endpoint.js";
import { adapter, gateOptions } from "../worker/install.js";
import { registry } from "./stub.js";
import { applySteps, camelSqlOf, type Sql, type TableStep } from "./tables.js";

/**
 * The deployment's key/value configuration store, in one scope because there is
 * one deployment: a Worker is bound to a single platform workspace for good. It
 * holds the public URL, the approved agent domains, and the admin agent's own
 * name and avatar.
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

  unset(key: string): void {
    this.#sql`DELETE FROM da_configs WHERE key = ${key}`;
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

// ---------------------------------------------------------------------------
// Key namespaces
// ---------------------------------------------------------------------------

/**
 * Keys the admin agent manages at runtime. Unlike {@link SystemConfigKeys},
 * these are exposed through admin tools and intentionally mutable by it.
 */
const OperatorConfigKeys = {
  /**
   * JSON array of approved domain patterns for remote (custom) A2A agents.
   * Each entry covers that domain and all its subdomains. An absent or empty
   * array means no remote agents are approved (deny-all). Changed through
   * `approveAgentDomain` / `withdrawAgentDomain` (`./agents`).
   */
  REMOTE_AGENT_ALLOWED_DOMAINS: "remote_agent_allowed_domains",
  /**
   * Public URL of the admin agent's avatar, generated via Workers AI and served
   * from the avatar Durable Object (`/icons/admin/{key}`). Read by the delivery
   * boundary to override the shared `admin` registry row's `iconUrl`. Managed
   * via the `self_set_avatar` admin tool.
   */
  ADMIN_ICON_URL: "admin_icon_url",
  /**
   * Display name of the admin agent, set by the admin itself via the
   * `self_set_display_name` tool, and read by the delivery boundary to override
   * the row's `displayName`. Write it only through {@link setAdminDisplayName},
   * which sanitizes it.
   */
  ADMIN_DISPLAY_NAME: "admin_display_name"
} as const;

/**
 * Keys written only by internal system code (first-request discovery). Not exposed through admin tools: writing one through
 * {@link setConfig} is an intentional operator override, not routine
 * configuration. Keep custom keys out of this namespace to avoid colliding with
 * them.
 */
export const SystemConfigKeys = {
  /**
   * The public origin (scheme + host) of this deployed worker. Recorded through
   * {@link recordVerifiedOrigin} by the adapter's ingress from the first
   * request it has authenticated, once per isolate cold-start, so a Workflow
   * (which has no `Request` in scope) can read it for JWT signing. Updates
   * automatically when Cloudflare recycles isolates after a domain change.
   */
  PUBLIC_URL: "public_url"
} as const;

const DOMAINS_KEY = OperatorConfigKeys.REMOTE_AGENT_ALLOWED_DOMAINS;

export type SystemConfigKey =
  (typeof SystemConfigKeys)[keyof typeof SystemConfigKeys];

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
 * Remove a config entry entirely (absence = unset).
 * No-op if the row does not exist.
 */
export async function unsetConfig(key: string): Promise<void> {
  await registry().unsetConfig(key);
}

// ---------------------------------------------------------------------------
// System config helpers
// ---------------------------------------------------------------------------

export async function getPublicUrl(): Promise<string | null> {
  return getConfig(SystemConfigKeys.PUBLIC_URL);
}

/**
 * Write the public origin. Internal on purpose: the stored value is the JWT
 * issuer and the `jku` host every agent trusts, so the only way in from
 * outside core is {@link recordVerifiedOrigin}, which says what the caller
 * must have checked first.
 */
async function setPublicUrl(url: string): Promise<void> {
  return setConfig(SystemConfigKeys.PUBLIC_URL, url);
}

/**
 * Record the gate's public origin, as seen on an inbound request.
 *
 * Call only after the adapter has authenticated that request (for Slack, its
 * signature): this value becomes the issuer of every token core mints and the
 * host of the JWKS agents fetch, so an unauthenticated caller reaching this
 * could poison the trust anchor. Refuses anything but a bare http(s) origin,
 * so a path, query or credentials can never be pinned as the issuer.
 */
export async function recordVerifiedOrigin(origin: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`not an origin: ${JSON.stringify(origin)}`);
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.origin !== origin
  ) {
    throw new Error(`not an origin: ${JSON.stringify(origin)}`);
  }
  return setPublicUrl(origin);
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

/** Read the admin agent's avatar URL (null = use the default bot icon). */
export async function getAdminIconUrl(): Promise<string | null> {
  return getConfig(OperatorConfigKeys.ADMIN_ICON_URL);
}

/** Set (upsert) the admin agent's avatar URL. */
export async function setAdminIconUrl(url: string): Promise<void> {
  return setConfig(OperatorConfigKeys.ADMIN_ICON_URL, url);
}

/**
 * Read the admin agent's display name (null = use the registry row's default).
 */
export async function getAdminDisplayName(): Promise<string | null> {
  return getConfig(OperatorConfigKeys.ADMIN_DISPLAY_NAME);
}

/**
 * Set (upsert) the admin agent's display name. The **only** writer of this key:
 * it sanitizes the name through the installed adapter's `sanitizeName`, so a
 * stored name can never carry a channel-wide mention into a message. Writing the key through
 * the generic {@link setConfig} bypasses that and is not allowed.
 */
export async function setAdminDisplayName(displayName: string): Promise<void> {
  return setConfig(
    OperatorConfigKeys.ADMIN_DISPLAY_NAME,
    adapter().sanitizeName(displayName)
  );
}
