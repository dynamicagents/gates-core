import {
  defineAdapter,
  type GateAdapter,
  type AdapterBuiltins
} from "../contract/adapter.js";
import type { ChannelRef } from "../contract/conversation.js";
import type { GateOptions } from "../contract/options.js";
import { installGate } from "../worker/install.js";

/**
 * An in-memory adapter: what a spec installs so core runs end to end without a
 * real one. It answers the questions core asks from its options, and records
 * every call core makes into it, in order, so a spec asserts on what core
 * delivered, asked or showed rather than on a platform's wire format.
 *
 * Its conventions are its own and deliberately plain: a channel id starting
 * with `D` is direct, and text is defanged of broadcast mentions the way a
 * chat platform would need. Nothing here is any real adapter's code.
 */

/** One call core made into the adapter. */
export interface TestAdapterCall {
  method: Exclude<keyof GateAdapter, "name" | "contractVersion" | "builtins">;
  args: unknown[];
}

/** The built-ins a test adapter declares: who always, behaviour as needed. */
export type TestAdapterBuiltins = Pick<AdapterBuiltins, "agents"> &
  Partial<Omit<AdapterBuiltins, "agents">>;

export interface TestAdapterOptions {
  /** Declare built-ins; omitted, the adapter has none. */
  builtins?: TestAdapterBuiltins;
  /** Whether a channel is direct. Defaults to an id starting with `D`. */
  isDirect?: (ref: ChannelRef) => boolean;
  /** The adapter's own cron work; omitted, the adapter declares none. */
  scheduled?: GateAdapter["scheduled"];
}

/** The calls a spec can make fail, the way a platform outage would. */
export type TestAdapterFallible = Extract<
  TestAdapterCall["method"],
  | "deliver"
  | "askHuman"
  | "updateHumanPrompt"
  | "notify"
  | "workStarted"
  | "workEnded"
>;

export interface TestAdapter extends GateAdapter {
  /** Every call core made into the adapter, oldest first. */
  readonly calls: TestAdapterCall[];
  /**
   * Methods that throw, after recording the call, until removed. Mutable, so a
   * spec can fail one delivery and let its retry through.
   */
  readonly failing: Set<TestAdapterFallible>;
}

/**
 * Broadcast mentions in both spellings a chat platform tends to accept: the
 * bracketed command (`<!channel>`, `<!here>`, `<!subteam^S1>`) and the plain
 * word (`@channel`, `@here`, `@everyone`). Defused by dropping the marker,
 * which no re-parse can turn back into a ping.
 */
const BRACKETED_BROADCAST = /<!([^>\n]*)>/g;
const PLAIN_BROADCAST = /(?<![\w@])@(channel|here|everyone)\b/gi;
/** C0 control characters except tab, newline and carriage return. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

function defuse(text: string): string {
  return text
    .replace(CONTROL_CHARACTERS, "")
    .replace(BRACKETED_BROADCAST, "$1")
    .replace(PLAIN_BROADCAST, "$1");
}

function notDeclared(method: string): never {
  throw new Error(
    `testAdapter: builtins.${method} was not given to this test adapter`
  );
}

/** Build a recording in-memory adapter. */
export function testAdapter(options: TestAdapterOptions = {}): TestAdapter {
  const calls: TestAdapterCall[] = [];
  const failing = new Set<TestAdapterFallible>();
  const record = (method: TestAdapterCall["method"], args: unknown[]) => {
    calls.push({ method, args });
    if (failing.has(method as TestAdapterFallible)) {
      throw new Error(`testAdapter: ${method} is failing`);
    }
  };
  let prompts = 0;

  const declared = options.builtins;
  const builtins: AdapterBuiltins | undefined = declared && {
    agents: declared.agents,
    identityFor: declared.identityFor ?? (() => notDeclared("identityFor")),
    endpoint: declared.endpoint ?? (() => notDeclared("endpoint")),
    transport: declared.transport ?? (() => notDeclared("transport")),
    callbackKey: declared.callbackKey ?? (() => notDeclared("callbackKey")),
    routes: declared.routes ?? (() => notDeclared("routes"))
  };

  const adapter = defineAdapter({
    name: "test",
    isDirect(ref) {
      return options.isDirect
        ? options.isDirect(ref)
        : ref.channelId.startsWith("D");
    },
    turnInstant(ref) {
      record("turnInstant", [ref]);
      return new Date(0).toISOString();
    },
    sanitize: defuse,
    sanitizeName(name) {
      return defuse(name).replace(/\s+/g, " ").trim();
    },
    async deliver(ref, reply) {
      record("deliver", [ref, reply]);
    },
    async askHuman(ref, form) {
      record("askHuman", [ref, form]);
      prompts += 1;
      return { promptId: `prompt-${prompts}` };
    },
    async updateHumanPrompt(form, state) {
      record("updateHumanPrompt", [form, state]);
    },
    async notify(ref, text) {
      record("notify", [ref, text]);
    },
    async workStarted(message) {
      record("workStarted", [message]);
    },
    async workEnded(message) {
      record("workEnded", [message]);
    },
    ...(options.scheduled
      ? {
          async scheduled(
            ...args: Parameters<NonNullable<GateAdapter["scheduled"]>>
          ) {
            record("scheduled", args);
            await options.scheduled?.(...args);
          }
        }
      : {}),
    ...(builtins ? { builtins } : {})
  });
  return Object.assign(adapter, { calls, failing });
}

/**
 * The options specs install with: an admin channel of the specs' own, and the
 * timing the Slack gate deploys, so a spec's defaults match production's.
 */
export const TEST_GATE_OPTIONS: GateOptions = {
  adminChannelId: "C_ADMIN",
  hitlTtlSeconds: 7 * 24 * 60 * 60,
  defaultTaskDeadlineSeconds: 60 * 60,
  taskRetentionSeconds: 30 * 24 * 60 * 60,
  defaultContextScope: "channel"
};

/**
 * Install a fresh {@link testAdapter} as the gate and return it. Pair with
 * `__resetGateForTests()` after each case, since a gate installs once per
 * isolate.
 */
export function installTestAdapter(
  options: TestAdapterOptions = {},
  gateOptions: GateOptions = TEST_GATE_OPTIONS
): TestAdapter {
  const adapter = testAdapter(options);
  installGate(adapter, gateOptions);
  return adapter;
}
