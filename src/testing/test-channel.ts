import {
  defineChannel,
  type ChannelAdapter,
  type ChannelBuiltins
} from "../contract/channel.js";
import type { ChannelRef } from "../contract/conversation.js";
import type { GateOptions } from "../contract/options.js";
import { installGate } from "../worker/install.js";

/**
 * An in-memory channel: what a spec installs so core runs end to end without a
 * real one. It answers the questions core asks from its options, and records
 * every call core makes into it, in order, so a spec asserts on what core
 * delivered, asked or nudged rather than on a channel's wire format.
 *
 * Its conventions are its own and deliberately plain: a channel id starting
 * with `D` is direct, and text is defanged of broadcast mentions the way a
 * chat channel would need. Nothing here is any real channel's code.
 */

/** One call core made into the channel. */
export interface TestChannelCall {
  method: Exclude<
    keyof ChannelAdapter,
    "name" | "contractVersion" | "builtins"
  >;
  args: unknown[];
}

/** The built-ins a test channel declares: who always, behaviour as needed. */
export type TestChannelBuiltins = Pick<ChannelBuiltins, "agents"> &
  Partial<Omit<ChannelBuiltins, "agents">>;

export interface TestChannelOptions {
  /** Declare built-ins; omitted, the channel has none. */
  builtins?: TestChannelBuiltins;
  /** Whether a channel is direct. Defaults to an id starting with `D`. */
  isDirect?: (ref: ChannelRef) => boolean;
  /** Channel names by id; an id not listed has no name. */
  channelNames?: Readonly<Record<string, string>>;
  /** The channel's own cron work; omitted, the channel declares none. */
  scheduled?: ChannelAdapter["scheduled"];
}

/** The calls a spec can make fail, the way a channel outage would. */
export type TestChannelFallible = Extract<
  TestChannelCall["method"],
  "deliver" | "askHuman" | "updateHumanPrompt" | "notify" | "taskLedgerChanged"
>;

export interface TestChannel extends ChannelAdapter {
  /** Every call core made into the channel, oldest first. */
  readonly calls: TestChannelCall[];
  /**
   * Methods that throw, after recording the call, until removed. Mutable, so a
   * spec can fail one delivery and let its retry through.
   */
  readonly failing: Set<TestChannelFallible>;
}

/**
 * Broadcast mentions in both spellings a chat channel tends to accept: the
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
    `testChannel: builtins.${method} was not given to this test channel`
  );
}

/** Build a recording in-memory channel. */
export function testChannel(options: TestChannelOptions = {}): TestChannel {
  const calls: TestChannelCall[] = [];
  const failing = new Set<TestChannelFallible>();
  const record = (method: TestChannelCall["method"], args: unknown[]) => {
    calls.push({ method, args });
    if (failing.has(method as TestChannelFallible)) {
      throw new Error(`testChannel: ${method} is failing`);
    }
  };
  let prompts = 0;

  const declared = options.builtins;
  const builtins: ChannelBuiltins | undefined = declared && {
    agents: declared.agents,
    identityFor: declared.identityFor ?? (() => notDeclared("identityFor")),
    endpoint: declared.endpoint ?? (() => notDeclared("endpoint")),
    transport: declared.transport ?? (() => notDeclared("transport")),
    callbackKey: declared.callbackKey ?? (() => notDeclared("callbackKey")),
    routes: declared.routes ?? (() => notDeclared("routes"))
  };

  const adapter = defineChannel({
    name: "test",
    isDirect(ref) {
      return options.isDirect
        ? options.isDirect(ref)
        : ref.channelId.startsWith("D");
    },
    async channelName(ref) {
      return options.channelNames?.[ref.channelId] ?? null;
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
    async taskLedgerChanged(eventId, change) {
      record("taskLedgerChanged", [eventId, change]);
    },
    ...(options.scheduled
      ? {
          async scheduled(
            ...args: Parameters<NonNullable<ChannelAdapter["scheduled"]>>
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
 * The timing policy specs install with: the values the Slack gate
 * deploys, so a spec's defaults match production's.
 */
export const TEST_GATE_OPTIONS: GateOptions = {
  hitlTtlSeconds: 7 * 24 * 60 * 60,
  defaultTaskDeadlineSeconds: 60 * 60,
  taskRetentionSeconds: 30 * 24 * 60 * 60,
  defaultContextScope: "channel"
};

/**
 * Install a fresh {@link testChannel} as the gate and return it. Pair with
 * `__resetGateForTests()` after each case, since a gate installs once per
 * isolate.
 */
export function installTestChannel(
  options: TestChannelOptions = {},
  gateOptions: GateOptions = TEST_GATE_OPTIONS
): TestChannel {
  const channel = testChannel(options);
  installGate(channel, gateOptions);
  return channel;
}
