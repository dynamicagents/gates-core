import {
  ADAPTER_CONTRACT_VERSION,
  type GateAdapter
} from "../contract/adapter.js";
import { ADMIN_AGENT_NAME, type GateBuiltins } from "../contract/builtins.js";
import type { GateEnv } from "../contract/env.js";
import {
  CONTEXT_SCOPES,
  GATE_OPTION_DEFAULTS,
  type GateOptions
} from "../contract/options.js";
import type { GateConfig } from "./create-gate.js";

/**
 * The installed gate: one adapter, its options and built-ins per isolate.
 *
 * A module-level slot rather than a value threaded through every call, because
 * core's callers include Workflow and Durable Object entrypoints the runtime
 * constructs itself, with no hook to pass anything in. Each of those isolates
 * loads the deploying Worker's entry module, whose top level calls `createGate`,
 * so the slot is filled before any of them runs.
 */
interface InstalledGate {
  adapter: GateAdapter<GateEnv>;
  options: Required<GateOptions>;
  builtins: GateBuiltins<GateEnv>;
}

let installed: InstalledGate | null = null;

/**
 * Thrown when the gate and its deployment disagree: a contract skew, an
 * invalid configuration, a second install, or a read before any install.
 */
export class GateSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateSetupError";
  }
}

const OPTION_KEYS = [
  "hitlTtlSeconds",
  "defaultTaskDeadlineSeconds",
  "taskRetentionSeconds"
] as const satisfies readonly (keyof GateOptions)[];

/**
 * Whether `value` is `https://` and a host, and nothing else. Never `http`: an agent
 * trusts a gate by its https origin alone, so none would take this one's tokens.
 */
function isOrigin(value: unknown): value is string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url !== null && url.protocol === "https:" && url.origin === value;
}

function assertContextScope(what: string, scope: unknown): void {
  if (!(CONTEXT_SCOPES as readonly unknown[]).includes(scope)) {
    throw new GateSetupError(
      `${what} must be one of ${CONTEXT_SCOPES.join(", ")}, got ${String(scope)}`
    );
  }
}

/**
 * What the gate states, and core's default for the rest. One given as `undefined` is
 * left out. Any other value is the gate's own, for {@link assertOptions} to judge.
 */
function withDefaults({
  hitlTtlSeconds = GATE_OPTION_DEFAULTS.hitlTtlSeconds,
  defaultTaskDeadlineSeconds = GATE_OPTION_DEFAULTS.defaultTaskDeadlineSeconds,
  taskRetentionSeconds = GATE_OPTION_DEFAULTS.taskRetentionSeconds,
  defaultContextScope = GATE_OPTION_DEFAULTS.defaultContextScope,
  ...required
}: GateOptions): Required<GateOptions> {
  return {
    ...required,
    hitlTtlSeconds,
    defaultTaskDeadlineSeconds,
    taskRetentionSeconds,
    defaultContextScope
  };
}

function assertOptions(options: Required<GateOptions>): void {
  if (!isOrigin(options.publicOrigin)) {
    // Compared letter by letter by every agent, so a trailing slash is another
    // issuer to them.
    throw new GateSetupError(
      "gate option publicOrigin must be the gate's address, such as " +
        "https://gate.example.com with nothing after it, got " +
        JSON.stringify(options.publicOrigin)
    );
  }
  const adminChannelId: unknown = options.adminChannelId;
  if (
    typeof adminChannelId !== "string" ||
    adminChannelId === "" ||
    adminChannelId !== adminChannelId.trim()
  ) {
    // Compared as it is on every message, so padding would match no channel.
    throw new GateSetupError(
      "gate option adminChannelId must be the id of the admin channel, " +
        `with no space around it, got ${JSON.stringify(adminChannelId)}`
    );
  }
  for (const key of OPTION_KEYS) {
    const value: unknown = options[key];
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new GateSetupError(
        `gate option ${key} must be a positive whole number of seconds, got ${String(value)}`
      );
    }
  }
  assertContextScope(
    "gate option defaultContextScope",
    options.defaultContextScope
  );
  if (options.taskRetentionSeconds <= options.hitlTtlSeconds) {
    throw new GateSetupError(
      `gate option taskRetentionSeconds (${options.taskRetentionSeconds}) must exceed ` +
        `hitlTtlSeconds (${options.hitlTtlSeconds}): a prompt open for its full TTL ` +
        "still has to find its task row"
    );
  }
}

/**
 * Fill the slot. Refuses an adapter built against another contract version, and
 * a second install: two gates in one isolate would silently answer every read
 * with whichever came last.
 */
export function installGate<Env extends GateEnv>({
  adapter,
  options: stated,
  builtins
}: GateConfig<Env>): void {
  if (installed) {
    throw new GateSetupError(
      `a gate is already installed (adapter "${installed.adapter.name}"); ` +
        "createGate runs once, at the top level of the Worker's entry module"
    );
  }
  if (adapter.contractVersion !== ADAPTER_CONTRACT_VERSION) {
    throw new GateSetupError(
      `adapter "${adapter.name}" was built against adapter contract v${adapter.contractVersion}, ` +
        `but this @dynamicagents/gates-core speaks v${ADAPTER_CONTRACT_VERSION}. ` +
        "Upgrade whichever of the two is behind: they publish from separate repos, " +
        "so a release train can leave one lagging."
    );
  }
  const options = withDefaults(stated);
  assertOptions(options);
  adapter.checkOptions?.(options);
  const agents = builtins?.agents;
  if (
    !Array.isArray(agents) ||
    agents.filter((agent) => agent?.name === ADMIN_AGENT_NAME).length !== 1
  ) {
    throw new GateSetupError(
      `gate builtins.agents must declare Agents Admin (name "${ADMIN_AGENT_NAME}") exactly once`
    );
  }
  for (const { name, contextScope } of agents) {
    // Its row keeps what is written first, and no admin can change it there.
    if (contextScope !== undefined) {
      assertContextScope(`built-in "${name}": contextScope`, contextScope);
    }
  }
  installed = {
    adapter: adapter as GateAdapter<GateEnv>,
    options,
    builtins: builtins as GateBuiltins<GateEnv>
  };
}

/**
 * The installed gate, or `null` before `createGate` has run. For the registry
 * alone, whose tables are usable without one; everything else reads through
 * {@link adapter} and {@link gateOptions}, which throw.
 */
export function installedGate(): InstalledGate | null {
  return installed;
}

function requireInstalled(): InstalledGate {
  if (!installed) {
    throw new GateSetupError(
      "no gate is installed: call createGate at the top level of the Worker's " +
        "entry module, so every isolate that loads it, Workflows and Durable " +
        "Objects included, has the gate before it runs"
    );
  }
  return installed;
}

/** The installed adapter. Throws before `createGate` has run. */
export function adapter(): GateAdapter<GateEnv> {
  return requireInstalled().adapter;
}

/** The built-ins supplied by the deployment. Throws before install. */
export function gateBuiltins(): GateBuiltins {
  return requireInstalled().builtins;
}

/**
 * The installed options, with core's default for each the gate left out. Throws before
 * `createGate` has run. The built-ins read them here too, so a deployment writes its
 * address, admin channel and defaults once.
 */
export function gateOptions(): Required<GateOptions> {
  return requireInstalled().options;
}

/** Empty the slot, so each spec installs its own gate. Test isolation only. */
export function resetInstalledGate(): void {
  installed = null;
}
