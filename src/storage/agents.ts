import type { BuiltinAgent } from "../contract/adapter.js";
import type { ContextScope } from "../contract/options.js";
import { adapter, gateOptions } from "../worker/install.js";
import { getAdminDisplayName, getAdminIconUrl } from "./configs.js";
import { registry } from "./stub.js";
import { applySteps, sqlOf, type Sql, type TableStep } from "./tables.js";

/** An agent in the registry: a built-in the adapter declares, or a remote one. */
export interface AgentRow {
  name: string;
  /**
   * Where this agent runs, and nothing else. `local` is one of this Worker's
   * own core tenants, dispatched in-process to its mounted A2A endpoint;
   * `remote` over HTTP at `a2aEndpoint`. *Which* agent it is, including which
   * built-in, is `tenantId`, on both paths. The gate sets this itself; no admin
   * chooses it, which is what keeps a registered agent from claiming to be
   * in-process.
   */
  kind: "local" | "remote";
  displayName: string | null;
  /** A gate-hosted, admin-generated avatar URL (never from the AgentCard). */
  iconUrl: string | null;
  /**
   * Always set: custom agents carry a real HTTP endpoint; built-ins use an
   * `http://{name}.local` sentinel, because their endpoint is derived from the
   * gate's own public URL at dispatch. Whether an agent is local is decided by
   * `kind`, not by this value.
   */
  a2aEndpoint: string;
  /**
   * Which agent at that location. One origin serves many agents over a single
   * A2A endpoint (spec §8.3.2), and the tenant is what picks between them:
   * dispatch sends it on every request and the remote refuses a request
   * without it.
   *
   * The table requires it, refuses `''` and has no default for it, so there is
   * no second sentinel beside `http://{name}.local`. Built-ins carry a real
   * tenant too, their own name, so the column means the same thing in every
   * row: see `isBuiltin` in dispatch.
   */
  tenantId: string;
  /**
   * The pinned AgentCard signing identity of a custom agent
   * (Trust-On-First-Use). Verified at registration; a later card signed by a
   * different key is rejected. Null for built-ins, whose key is this Worker's
   * own `A2A_SIGNING_KEY` and is pinned by construction.
   */
  cardSigningJku: string | null;
  cardSigningKid: string | null;
  enabled: boolean;
  /**
   * When the agent is woken: `mention` = only on a name mention (machine or
   * display name); `channel_messages` = every channel message.
   */
  notifyOn: "mention" | "channel_messages";
  /**
   * How long THIS agent gets to finish one processing leg before its task is
   * canceled and the channel is told. Every row carries a concrete deadline, so
   * nothing downstream has to decide what an absent one means: there is no "no
   * limit".
   *
   * The column has no default, so the gate's `defaultTaskDeadlineSeconds`
   * (`GateOptions`) is the only one, and a write path that forgets the column
   * fails loudly instead of quietly storing an hour nobody chose.
   */
  taskDeadlineSeconds: number;
  /**
   * How far this agent's `contextId` reaches: see `CONTEXT_SCOPES` in
   * `src/contract/options.ts`. No column default either, for the same reason;
   * the one there is is the gate's `defaultContextScope`.
   */
  contextScope: ContextScope;
  /** Unix seconds, as every timestamp in these tables is. */
  createdAt: number;
  updatedAt: number;
}
/**
 * Where an agent runs: `local` is one of this Worker's own core tenants (the
 * built-ins the adapter declares), `remote` is reached over HTTP at its endpoint.
 */
export type AgentKind = AgentRow["kind"];
export type NotifyOn = AgentRow["notifyOn"];

export interface RegisterAgentInput {
  name: string;
  kind: AgentKind;
  displayName?: string | null;
  /** Required: custom agents are remote and addressed by this HTTP endpoint. */
  a2aEndpoint: string;
  /**
   * Required (no default): which agent to address at that endpoint.
   *
   * One origin serves several agents over a single A2A endpoint, so the
   * endpoint alone does not identify one. Non-empty for every kind — built-ins
   * carry their own (`admin`, `onboarding`) rather than a placeholder.
   */
  tenantId: string;
  /** Required (no default): when the agent is woken — mention vs every message. */
  notifyOn: NotifyOn;
  /**
   * This agent's processing-leg budget in seconds. Optional *here* only so the
   * fallback lives in exactly one place: omitted, the row is written with the
   * gate's `defaultTaskDeadlineSeconds` (see `GateOptions`). The column itself has no database
   * default, and the stored value is never null — an agent always has a limit —
   * so no reader has to coalesce.
   */
  taskDeadlineSeconds?: number;
  /**
   * How far this agent's `contextId` reaches. Optional *here* only, as
   * `taskDeadlineSeconds` is: omitted, the row is written with the gate's
   * `defaultContextScope` (see `GateOptions`).
   */
  contextScope?: ContextScope;
  /** Pinned AgentCard signing identity (custom agents; verified at registration). */
  cardSigningJku?: string | null;
  cardSigningKid?: string | null;
  /** Gate-hosted, admin-generated avatar URL (never sourced from the AgentCard). */
  iconUrl?: string | null;
}

/** Patch for `updateAgent` — only provided fields are written. */
export interface UpdateAgentPatch {
  displayName?: string | null;
  iconUrl?: string | null;
  a2aEndpoint?: string;
  tenantId?: string;
  enabled?: boolean;
  notifyOn?: NotifyOn;
  /**
   * New leg budget in seconds. Absent leaves the stored value alone, like every
   * other field here; there is no way to clear it, because "no deadline" is not a
   * state an agent can be in. Resetting means passing the default explicitly.
   *
   * The new value applies to tasks started after the change. A task already being
   * watched keeps the deadline it started with — the ReactionWorkflow reads an
   * agent's budget once, when it first sees the task.
   */
  taskDeadlineSeconds?: number;
  /**
   * New context scope. It applies to tasks started after the change: an open
   * task keeps the `contextId` it was started with (`AgentTaskRow.contextId`).
   */
  contextScope?: ContextScope;
  cardSigningJku?: string | null;
  cardSigningKid?: string | null;
}

const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE da_agents (
      name TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      display_name TEXT,
      icon_url TEXT,
      a2a_endpoint TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      card_signing_jku TEXT,
      card_signing_kid TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      notify_on TEXT NOT NULL,
      task_deadline_seconds INTEGER NOT NULL,
      context_scope TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      CONSTRAINT da_agents_name_lowercase CHECK (name = lower(name)),
      CONSTRAINT da_agents_tenant_id_nonempty CHECK (tenant_id <> '')
    )`;
    // The channels each agent is in. Several agents can share a channel; their
    // names tell them apart.
    sql`CREATE TABLE da_agent_channels (
      channel_id TEXT NOT NULL,
      agent_name TEXT NOT NULL REFERENCES da_agents (name),
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (channel_id, agent_name)
    )`;
    sql`CREATE INDEX da_agent_channels_agent ON da_agent_channels (agent_name)`;
  }
];

interface StoredAgent {
  name: string;
  kind: AgentKind;
  display_name: string | null;
  icon_url: string | null;
  a2a_endpoint: string;
  tenant_id: string;
  card_signing_jku: string | null;
  card_signing_kid: string | null;
  enabled: number;
  notify_on: NotifyOn;
  task_deadline_seconds: number;
  context_scope: ContextScope;
  created_at: number;
  updated_at: number;
}

function toAgentRow(row: StoredAgent): AgentRow {
  return {
    name: row.name,
    kind: row.kind,
    displayName: row.display_name,
    iconUrl: row.icon_url,
    a2aEndpoint: row.a2a_endpoint,
    tenantId: row.tenant_id,
    cardSigningJku: row.card_signing_jku,
    cardSigningKid: row.card_signing_kid,
    enabled: row.enabled !== 0,
    notifyOn: row.notify_on,
    taskDeadlineSeconds: row.task_deadline_seconds,
    contextScope: row.context_scope,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/** What a new row is written with, every default already decided. */
export type NewAgent = Omit<AgentRow, "enabled" | "createdAt" | "updatedAt">;

/** The agent tables, inside the registry. */
export class Agents {
  readonly #sql: Sql;

  constructor(storage: DurableObjectStorage) {
    applySteps(storage, "da_agents", STEPS);
    this.#sql = sqlOf(storage);
  }

  register(agent: NewAgent): AgentRow {
    const [row] = this.#sql<StoredAgent>`
      INSERT INTO da_agents (
        name, kind, display_name, icon_url, a2a_endpoint, tenant_id,
        card_signing_jku, card_signing_kid, notify_on, task_deadline_seconds,
        context_scope
      ) VALUES (
        ${agent.name}, ${agent.kind}, ${agent.displayName}, ${agent.iconUrl},
        ${agent.a2aEndpoint}, ${agent.tenantId}, ${agent.cardSigningJku},
        ${agent.cardSigningKid}, ${agent.notifyOn},
        ${agent.taskDeadlineSeconds}, ${agent.contextScope}
      )
      RETURNING *`;
    return toAgentRow(row);
  }

  /**
   * Bring the built-ins' rows to what the adapter declares: a missing one is
   * inserted, and one that is there takes the declared display name and
   * `notify_on`. Its other columns are the registry's once written, so an admin
   * who disabled a built-in or changed its deadline keeps that.
   *
   * Only `local` rows are touched: a remote agent already registered under a
   * built-in's name stays what it is, and never becomes in-process.
   */
  declareBuiltins(
    builtins: readonly BuiltinAgent[],
    defaults: Pick<AgentRow, "taskDeadlineSeconds" | "contextScope">
  ): void {
    for (const { name, displayName, notifyOn } of builtins) {
      this.#sql`
        INSERT INTO da_agents (
          name, kind, display_name, a2a_endpoint, tenant_id, notify_on,
          task_deadline_seconds, context_scope
        ) VALUES (
          ${name}, 'local', ${displayName}, ${`http://${name}.local`}, ${name},
          ${notifyOn}, ${defaults.taskDeadlineSeconds}, ${defaults.contextScope}
        )
        ON CONFLICT (name) DO UPDATE SET
          display_name = excluded.display_name,
          notify_on = excluded.notify_on,
          updated_at = unixepoch()
        WHERE kind = 'local' AND (
          display_name IS NOT excluded.display_name
          OR notify_on <> excluded.notify_on
        )`;
    }
  }

  attachChannel(agentName: string, channelId: string): void {
    this.#sql`
      INSERT INTO da_agent_channels (agent_name, channel_id)
      VALUES (${agentName}, ${channelId})
      ON CONFLICT DO NOTHING`;
  }

  get(name: string): AgentRow | null {
    const [row] = this.#sql<StoredAgent>`
      SELECT * FROM da_agents WHERE name = ${name}`;
    return row ? toAgentRow(row) : null;
  }

  list(): AgentRow[] {
    return this.#sql<StoredAgent>`SELECT * FROM da_agents`.map(toAgentRow);
  }

  forChannel(channelId: string): AgentRow[] {
    return this.#sql<StoredAgent>`
      SELECT a.* FROM da_agent_channels c
      JOIN da_agents a ON a.name = c.agent_name
      WHERE c.channel_id = ${channelId} AND a.enabled = 1`.map(toAgentRow);
  }

  inChannel(channelId: string, agentName: string): AgentRow | null {
    const [row] = this.#sql<StoredAgent>`
      SELECT a.* FROM da_agent_channels c
      JOIN da_agents a ON a.name = c.agent_name
      WHERE c.channel_id = ${channelId} AND c.agent_name = ${agentName}
        AND a.enabled = 1`;
    return row ? toAgentRow(row) : null;
  }

  channelsOf(agentNames: string[]): { agentName: string; channelId: string }[] {
    return this.#sql<{ agent_name: string; channel_id: string }>`
      SELECT agent_name, channel_id FROM da_agent_channels
      WHERE agent_name IN (SELECT value FROM json_each(${JSON.stringify(agentNames)}))`.map(
      (row) => ({ agentName: row.agent_name, channelId: row.channel_id })
    );
  }

  /** `patch` as {@link UpdateAgentPatch} means it: absent leaves alone. */
  update(name: string, patch: UpdateAgentPatch): AgentRow | null {
    const current = this.get(name);
    if (!current) return null;
    // The read and the write are one step: nothing else runs in the object
    // until this returns.
    const next: AgentRow = { ...current, ...definedFields(patch) };
    const [row] = this.#sql<StoredAgent>`
      UPDATE da_agents SET
        display_name = ${next.displayName},
        icon_url = ${next.iconUrl},
        a2a_endpoint = ${next.a2aEndpoint},
        tenant_id = ${next.tenantId},
        enabled = ${next.enabled ? 1 : 0},
        notify_on = ${next.notifyOn},
        task_deadline_seconds = ${next.taskDeadlineSeconds},
        context_scope = ${next.contextScope},
        card_signing_jku = ${next.cardSigningJku},
        card_signing_kid = ${next.cardSigningKid},
        updated_at = unixepoch()
      WHERE name = ${name}
      RETURNING *`;
    return toAgentRow(row);
  }

  /** Delete the agent and its channels. Its tasks and prompts must be gone. */
  delete(name: string): void {
    this.#sql`DELETE FROM da_agent_channels WHERE agent_name = ${name}`;
    this.#sql`DELETE FROM da_agents WHERE name = ${name}`;
  }

  detachChannel(agentName: string, channelId: string): void {
    this.#sql`
      DELETE FROM da_agent_channels
      WHERE agent_name = ${agentName} AND channel_id = ${channelId}`;
  }
}

/** `patch` without the fields it names as `undefined`, which a spread would write. */
function definedFields(patch: UpdateAgentPatch): UpdateAgentPatch {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined)
  );
}

/**
 * Insert a new agent row. Caller is responsible for uniqueness checks.
 *
 * `displayName` is sanitized here, at the write, so no unsafe name can enter the
 * table in the first place, through the installed adapter's `sanitizeName`. This is the last
 * writer in the path, and the admin tools reject a *human-chosen* name outright
 * rather than silently rewriting it; sanitizing here covers the names the gate
 * does not control (a remote agent's own A2A card).
 *
 * The platform is the only sink this makes a name safe for. A built-in also
 * reads the name, in a tool result, where it is data rather than a speaker: a
 * speaker is named only by the `<turn>` that opens a user message, so a card
 * name that spells a wrapper is text.
 */
export async function registerAgent(
  input: RegisterAgentInput
): Promise<AgentRow> {
  return registry().registerAgent({
    name: input.name.trim().toLowerCase(),
    kind: input.kind,
    displayName: adapter().sanitizeName(input.displayName ?? "") || null,
    iconUrl: input.iconUrl?.trim() || null,
    a2aEndpoint: input.a2aEndpoint,
    tenantId: input.tenantId,
    notifyOn: input.notifyOn,
    taskDeadlineSeconds:
      input.taskDeadlineSeconds ?? gateOptions().defaultTaskDeadlineSeconds,
    contextScope: input.contextScope ?? gateOptions().defaultContextScope,
    cardSigningJku: input.cardSigningJku ?? null,
    cardSigningKid: input.cardSigningKid ?? null
  });
}

/** Attach an agent to a channel (idempotent). */
export async function attachAgentChannel(input: {
  agentName: string;
  channelId: string;
}): Promise<void> {
  await registry().attachAgentChannel(input.agentName, input.channelId);
}

export async function getAgent(name: string): Promise<AgentRow | null> {
  return registry().getAgent(name);
}

/** How an agent presents in Slack: `chat.postMessage`'s `username` + `icon_url`. */
export interface AgentRenderIdentity {
  /** Never null — the display name, falling back to the machine name. */
  displayName: string;
  /** Null = Slack renders the default bot icon. */
  iconUrl: string | null;
}

/**
 * Resolve how `agent` should render when posting.
 *
 * For every agent this is just its registry row, except the admin. Its row
 * holds what the adapter declares it as, and the name and avatar it chooses for
 * itself are config values (written by `self_set_avatar` /
 * `self_set_display_name`). Reading the row directly renders it under its
 * declared name with no avatar, so every path that posts as an agent must come
 * through here.
 */
export async function agentRenderIdentity(
  agent: AgentRow
): Promise<AgentRenderIdentity> {
  // Names are safe by construction here: every writer sanitizes (registerAgent,
  // updateAgent, setAdminDisplayName), so nothing needs defanging at render.
  const row: AgentRenderIdentity = {
    displayName: agent.displayName ?? agent.name,
    iconUrl: agent.iconUrl ?? null
  };
  // Both fields, in the order dispatch routes on them: `kind` decides built-in
  // or remote, `tenantId` decides *which* built-in (see `isBuiltin` in
  // dispatch). Tenant alone would be the wrong question here — a
  // tenant id names an agent at *its own* endpoint, registration accepts any
  // string, and a remote agent whose operator happens to call it `admin` would
  // then post its replies and its human-in-the-loop prompts under the name and
  // avatar this deployment's admin chose for itself.
  if (agent.kind !== "local" || agent.tenantId !== "admin") return row;

  const [displayName, iconUrl] = await Promise.all([
    getAdminDisplayName(),
    getAdminIconUrl()
  ]);
  return {
    displayName: displayName || row.displayName,
    iconUrl: iconUrl || row.iconUrl
  };
}

export async function listAgents(): Promise<AgentRow[]> {
  return registry().listAgents();
}

/** Enabled agents configured for a channel, used for context default routing. */
export async function getAgentsForChannel(
  channelId: string
): Promise<AgentRow[]> {
  return registry().getAgentsForChannel(channelId);
}

/** Check if a specific agent is configured and enabled for a channel. */
export async function getAgentInChannel(
  channelId: string,
  agentName: string
): Promise<AgentRow | null> {
  return registry().getAgentInChannel(channelId, agentName);
}

/** Channel ids this agent is attached to. */
export async function getAgentChannels(agentName: string): Promise<string[]> {
  const rows = await registry().listChannelsForAgents([agentName]);
  return rows.map((row) => row.channelId);
}

/** Channel ids for a set of agents in one query (avoids N+1 in list paths). */
export async function listChannelsForAgents(
  agentNames: string[]
): Promise<{ agentName: string; channelId: string }[]> {
  if (agentNames.length === 0) return [];
  return registry().listChannelsForAgents(agentNames);
}

/**
 * Update mutable fields of an agent. Only provided patch fields are written.
 * `displayName` is sanitized on the way in for the same reason as in
 * {@link registerAgent}.
 */
export async function updateAgent(
  name: string,
  patch: UpdateAgentPatch
): Promise<AgentRow | null> {
  return registry().updateAgent(name, {
    ...patch,
    ...(patch.displayName !== undefined
      ? { displayName: adapter().sanitizeName(patch.displayName ?? "") || null }
      : {}),
    ...(patch.iconUrl !== undefined
      ? { iconUrl: patch.iconUrl?.trim() || null }
      : {})
  });
}

/**
 * Delete an agent and everything that references it: its channels, its tasks
 * and its prompts. All or nothing, so a failure never leaves an agent that is
 * registered but in no channel.
 */
export async function unregisterAgent(name: string): Promise<void> {
  await registry().unregisterAgent(name);
}

/** Detach an agent from a channel. */
export async function detachAgentChannel(
  agentName: string,
  channelId: string
): Promise<void> {
  await registry().detachAgentChannel(agentName, channelId);
}
