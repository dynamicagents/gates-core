import {
  CHANNEL_CONTRACT_VERSION,
  type ChannelAdapter
} from "../contract/channel.js";
import type { GateEnv } from "../contract/env.js";
import { CONTEXT_SCOPES, type GateOptions } from "../contract/options.js";

/**
 * The installed gate: one channel and one set of options per isolate.
 *
 * A module-level slot rather than a value threaded through every call, because
 * core's callers include Workflow and Durable Object entrypoints the runtime
 * constructs itself, with no hook to pass anything in. Each of those isolates
 * loads the deploying Worker's entry module, whose top level calls `createGate`,
 * so the slot is filled before any of them runs.
 */
interface InstalledGate {
  channel: ChannelAdapter<GateEnv>;
  options: GateOptions;
}

let installed: InstalledGate | null = null;

/**
 * Thrown when the gate and its deployment disagree: a contract skew, an
 * invalid option, a second install, or a read before any install.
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

function assertOptions(options: GateOptions): void {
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
  if (
    !(CONTEXT_SCOPES as readonly unknown[]).includes(
      options.defaultContextScope
    )
  ) {
    throw new GateSetupError(
      `gate option defaultContextScope must be one of ${CONTEXT_SCOPES.join(", ")}, ` +
        `got ${String(options.defaultContextScope)}`
    );
  }
  if (options.taskRetentionSeconds <= options.hitlTtlSeconds) {
    throw new GateSetupError(
      `gate option taskRetentionSeconds (${options.taskRetentionSeconds}) must exceed ` +
        `hitlTtlSeconds (${options.hitlTtlSeconds}): a prompt open for its full TTL ` +
        "still has to find its task row"
    );
  }
}

/**
 * Fill the slot. Refuses a channel built against another contract version, and
 * a second install: two gates in one isolate would silently answer every read
 * with whichever came last.
 */
export function installGate<Env extends GateEnv>(
  channel: ChannelAdapter<Env>,
  options: GateOptions
): void {
  if (installed) {
    throw new GateSetupError(
      `a gate is already installed (channel "${installed.channel.name}"); ` +
        "createGate runs once, at the top level of the Worker's entry module"
    );
  }
  if (channel.contractVersion !== CHANNEL_CONTRACT_VERSION) {
    throw new GateSetupError(
      `channel "${channel.name}" was built against channel contract v${channel.contractVersion}, ` +
        `but this @dynamicagents/gates-core speaks v${CHANNEL_CONTRACT_VERSION}. ` +
        "Upgrade whichever of the two is behind: they publish from separate repos, " +
        "so a release train can leave one lagging."
    );
  }
  assertOptions(options);
  installed = { channel: channel as ChannelAdapter<GateEnv>, options };
}

/**
 * The installed gate, or `null` before `createGate` has run. For the registry
 * alone, whose tables are usable without one; everything else reads through
 * {@link channel} and {@link gateOptions}, which throw.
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

/** The installed channel adapter. Throws before `createGate` has run. */
export function channel(): ChannelAdapter<GateEnv> {
  return requireInstalled().channel;
}

/** The installed options. Throws before `createGate` has run. */
export function gateOptions(): GateOptions {
  return requireInstalled().options;
}

/** Empty the slot, so each spec installs its own gate. Test isolation only. */
export function resetInstalledGate(): void {
  installed = null;
}
