# @dynamicagents/gates-core

The platform-agnostic core of a Dynamic Agents gate on Cloudflare Workers.
It holds what every gate does whatever platform people talk on: agent auth, the
A2A crossing, routing, the life of a turn from a message to its last task's end,
push notifications and human-in-the-loop prompts. An adapter plugs in through one
contract, `GateAdapter`.

```text
@dynamicagents/g2a-protocol  ->  gates-core  ->  gates-adapters (/slack)  ->  gates-builtins (/slack)  ->  a deploying gate
```

Core calls the adapter and never imports one, so an adapter package
depends on this one and not the other way round. A change to the published contract bumps
`ADAPTER_CONTRACT_VERSION` and this package's minor; [`AGENTS.md`](AGENTS.md)
has that rule and the invariants a change here must keep.

## Install

```bash
npm install @dynamicagents/gates-core
```

## Use

An adapter package defines its adapter:

```ts
import { defineAdapter } from "@dynamicagents/gates-core";

export const myAdapter = defineAdapter({
  name: "my-platform",
  contractVersion: 2
  // ...every GateAdapter method
});
```

`contractVersion` is the adapter contract the adapter is written against, as a
literal. `createGate` refuses an adapter whose version differs from the
installed core's. Left out, `defineAdapter` fills it in from that same installed
core, so the check could never fail for an adapter published on its own. The
contract and what each member must do are in
[`src/contract/adapter.ts`](src/contract/adapter.ts).

The adapter's `routes` serve the platform's webhooks. They verify what the platform
sent, put it in core's terms and hand it over, off the platform's ack:

```ts
import { receiveStop, receiveTurn } from "@dynamicagents/gates-core/turns";

ctx.waitUntil(receiveTurn(turn)); // someone posted a message
ctx.waitUntil(receiveStop(stop)); // someone stopped what a message started
```

Core does the rest and calls the adapter to show it: which agents the message
wakes, whether it joins a task already open, their deadlines, what the thread is
told when one can't be reached. `workStarted` and `workEnded` say when a message
has agents working on it, and when it no longer does. `messageJoined`, which an
adapter may leave out, says that a message went onto tasks already open, and so
shows no work of its own.

A message joins the task its agent has open in the same thread. It also joins one
the agent is working on elsewhere in the channel, when both share a session (see
`contextScope`) and would be answered in the same place. So with the `channel` scope,
two messages in a row at a channel's top level are one task, with one answer.

The deploying gate installs it once, at the top level of its Worker entry
module, so Workflow and Durable Object isolates that load the same module have
it too:

```ts
import { env } from "cloudflare:workers";
import { createGate } from "@dynamicagents/gates-core/worker";

const gate = createGate<Env>({
  adapter: myAdapter,
  builtins: myBuiltins,
  options: {
    publicOrigin: env.PUBLIC_ORIGIN,
    adminChannelId: env.ADMIN_CHANNEL_ID
  }
});

// The runtime resolves a Workflow's and a Durable Object's `class_name` from the
// entry module's exports. Re-exporting each class by name, rather than
// destructuring one off `gate`, also lets `wrangler types` name it in `Env`.
export {
  CancelWorkflow,
  GateRegistry,
  MessageWorkflow
} from "@dynamicagents/gates-core/worker";

export default {
  fetch: gate.fetch,
  scheduled: gate.scheduled
} satisfies ExportedHandler<Env>;
```

`gate.fetch` serves the public JWKS, the agents' push callback
(`/a2a/notifications`), the built-in agents' routes and then the platform's
webhooks, with a 404 for the rest. An entry module with routes of its own serves
them before it calls `gate.fetch`. `gate.scheduled`
runs the adapter's own cron hook, for an adapter that has one: core needs no cron.
The bindings core reads are `GateEnv` ([`src/contract/env.ts`](src/contract/env.ts)),
and what the deployment decides is `GateOptions`
([`src/contract/options.ts`](src/contract/options.ts)): its address and its admin
channel, and whichever of [the defaults](#defaults) it changes.

`publicOrigin` is the address the gate is reached at, as `https://gate.example.com`
with nothing after it. Agents know the gate by it: it is the issuer of every token
the gate signs, where they fetch the key to check one, and where they report back.
To change it later is to ask every agent to trust a new gate.

`adminChannelId` is the id of the channel whose members administer the gate, as
the platform spells its ids. Create that channel before the first
deploy. Core never looks it up by name, so a rename does not move it and nothing
at runtime can: changing it is a deploy.

`builtins` are the agents a gate hosts in its own Worker, and
[`@dynamicagents/gates-builtins`](https://github.com/dynamicagents/gates-builtins) has them
ready: Agents Admin, which core requires under the name `admin` and routes in the admin
channel, and an onboarding agent for direct messages. A Slack gate passes its
`slackBuiltins`, and an adapter of your own gets the same agents through its
`createBuiltins`.

Only built-ins are woken in the admin channel and in direct messages: a registered agent
works in the other channels it is attached to. Built-ins read the gate's address, admin channel and
defaults with `gateOptions()`, from `./agents`, so the deployment writes them once, for
`createGate`.

The example reads both from variables of the Worker, so each environment can have its
own:

```jsonc
// wrangler.jsonc
"vars": {
  "PUBLIC_ORIGIN": "https://gate.example.com",
  "ADMIN_CHANNEL_ID": "C0123456789"
}
```

A built-in starts with the gate's `defaultContextScope`, unless it declares a
`contextScope` of its own in `builtins.agents`. A DM agent whose conversation is the
whole channel declares `channel`, so it doesn't start afresh at each message on a gate
whose default is `thread`. The scope is written when the built-in's row is created: one
declared later leaves an existing row as it is.

The gate keeps its channels' names, agents, tasks, prompts and configuration in
one Durable Object, `GateRegistry`, which the deployment binds as `GATE_REGISTRY`:

```jsonc
// wrangler.jsonc
"durable_objects": {
  "bindings": [{ "name": "GATE_REGISTRY", "class_name": "GateRegistry" }]
},
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["GateRegistry"] }]
```

Each message and each stop is carried out by a Workflow of core's, which the
deployment binds too. Cloudflare scopes Workflow `name` values to the account,
so check that those names are available before deploying a new gate. Keep the
`binding` and `class_name` values as shown.
[Wrangler Workflows configuration](https://developers.cloudflare.com/workers/wrangler/configuration/#workflows)

```jsonc
// wrangler.jsonc
// For a new gate, prefix every Workflow name with its deployed Worker name.
// Use a distinct prefix for each gate and environment in the same account.
// When updating an existing gate, keep its current Workflow names.
"name": "my-gate",
"workflows": [
  { "name": "my-gate-message-workflow", "binding": "MESSAGE_WORKFLOW", "class_name": "MessageWorkflow" },
  { "name": "my-gate-cancel-workflow", "binding": "CANCEL_WORKFLOW", "class_name": "CancelWorkflow" }
]
```

The registry creates and changes its own tables as it starts, and writes a row for each
built-in agent the gate declares, so a gate has no database to create, no
schema to migrate and nothing to seed.

When moving an existing D1 gate, call `await armRegistryAlarm()` from
`@dynamicagents/gates-core/worker` in the importing Worker after the SQLite copy
commits. This schedules the earliest imported deadline, including overdue work,
without waiting for another message. It is safe to repeat after checking the
import or retrying it.

`createGate` throws a `GateSetupError` for an adapter built against another
contract version (naming both), invalid options, a missing or duplicated
`admin` built-in, a built-in's invalid `contextScope`, or a second install in one
isolate.

### Defaults

A gate states one of these in `options` only to change it:

| option                       | left out    | what it decides                                                                      |
| ---------------------------- | ----------- | ------------------------------------------------------------------------------------ |
| `hitlTtlSeconds`             | 7 days      | how long a question waits for a person before the gate closes it and tells the agent |
| `defaultTaskDeadlineSeconds` | 1 hour      | how long an agent registered without a deadline has for one leg of a task            |
| `taskRetentionSeconds`       | 30 days     | how long the gate remembers a task, which has to be longer than `hitlTtlSeconds`     |
| `defaultContextScope`        | `"channel"` | which messages share one session with an agent registered without a scope            |

The first three are a whole number of seconds, and the scope is `"agent"`, `"channel"` or
`"thread"`. A patch never changes a default, so a gate that leaves one out keeps its value
until it moves to a new minor.

## Subpaths

| subpath     | who calls it         | what it is                                                                                    |
| ----------- | -------------------- | --------------------------------------------------------------------------------------------- |
| `.`         | an adapter package   | the adapter contract: `defineAdapter`, `GateAdapter`, its types, and `GateOptions`            |
| `./worker`  | the entry module     | `createGate`, and the classes it exports: `GateRegistry`, `MessageWorkflow`, `CancelWorkflow` |
| `./turns`   | an adapter's ingress | `receiveTurn` and `receiveStop`: what it hands a message or a stop to                         |
| `./hitl`    | an adapter's prompts | an agent's question to show, a draft to keep, and `answerHumanPrompt` for a person's answer   |
| `./storage` | an adapter's sync    | the names of the platform's channels, and values of the adapter's own                         |
| `./agents`  | the built-in agents  | registering a remote agent, its channels, the domains one may live on, and the gate's options |
| `./testing` | specs only           | see [Testing](#testing)                                                                       |

Everything else is core's own, and no subpath reaches it. Each barrel names what it
exports, so a new export is a line someone wrote.

Core keeps the name of each channel, which only the adapter package can list: it
passes them to `saveChannelNames`, usually from its `scheduled` hook. A channel
with no name saved is shown to agents by its id.

An adapter keeps what else it needs to remember of its platform, such as its users'
names, with `saveAdapterValues` and `getAdapterValue`: text, under keys of its own.

## Testing

`./testing` is what a spec needs and a deployment never does. No runtime
subpath imports it.

| export                                                                                      | for                                                                              |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `TEST_GATE_OPTIONS`                                                                         | a valid `GateOptions` for specs                                                  |
| `useStorageReset`                                                                           | wiping every Durable Object, the registry among them, before each case of a file |
| `registrySql`                                                                               | one SQL statement on the registry's tables, for what no exported function does   |
| `clearJwksCache`, `__resetGateForTests`                                                     | module state a spec file's cases would otherwise share                           |
| `agentEndpoint`                                                                             | an agent, as the `fetch` a spec stubs: it records each call and answers it       |
| `accepts`, `cancels`, `refuses`, `repliesInline`                                            | what that agent answers a call with                                              |
| `makeTask`, `makeSnapshot`, `taskEnvelope`, `notificationBody`, `agentMessage` and the like | A2A values, encoded as a real agent encodes them                                 |
| `choiceForm`, `approvalForm`                                                                | a question an agent asks a person                                                |
| `createAgentTask`, `suspendForInput`, `createHitlForm`, `deliverHitlRequest` and the like   | what core does as a task goes along, to put one where a case starts              |
| `adapter`, `gateOptions`                                                                    | what is installed                                                                |

The registry declares the installed gate's built-ins as it starts, so a case
that needs them installs its adapter before its first read or write.

## Working on this package

```bash
npm install
npm run check   # peer ranges, comment paths, types, prettier, eslint, tsc, build, verify:exports
npm test        # vitest, inside real workerd
```

[`AGENTS.md`](AGENTS.md) has the rules for changing it.

## License

Apache-2.0
