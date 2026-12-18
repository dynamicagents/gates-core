# @dynamicagents/gates-core

The channel-agnostic core of a Dynamic Agents gate on Cloudflare Workers.
It holds what every gate does whatever channel people talk in: agent auth, the
A2A crossing, dispatch, push notifications, human-in-the-loop prompts and
routing. A channel plugs in through one contract, `ChannelAdapter`.

```text
@dynamicagents/g2a-protocol  ->  gates-core  ->  gates-channels (/slack)  ->  a deploying gate
```

Core calls the adapter and never imports a channel, so a channel package
depends on this one and not the other way round. A change to the contract bumps
`CHANNEL_CONTRACT_VERSION` and this package's minor; [`AGENTS.md`](AGENTS.md)
has that rule and the invariants a change here must keep.

## Install

```bash
npm install @dynamicagents/gates-core
```

## Use

A channel package defines its adapter:

```ts
import { defineChannel } from "@dynamicagents/gates-core";

export const myChannel = defineChannel({
  name: "my-channel",
  contractVersion: 1
  // ...every ChannelAdapter method
});
```

`contractVersion` is the channel contract the adapter is written against, as a
literal. `createGate` refuses an adapter whose version differs from the
installed core's. Left out, `defineChannel` fills it in from that same installed
core, so the check could never fail for a channel published on its own. The
contract and what each member must do are in
[`src/contract/channel.ts`](src/contract/channel.ts).

The deploying gate installs it once, at the top level of its Worker entry
module, so Workflow and Durable Object isolates that load the same module have
it too:

```ts
import { createGate } from "@dynamicagents/gates-core/worker";

const gate = createGate({
  channel: myChannel,
  options: {
    hitlTtlSeconds: 7 * 24 * 60 * 60,
    defaultTaskDeadlineSeconds: 60 * 60,
    taskRetentionSeconds: 30 * 24 * 60 * 60,
    defaultContextScope: "channel"
  }
});

// The runtime resolves a Workflow's `class_name` from the entry module's
// exports. Re-exporting the class by name, rather than destructuring it off
// `gate`, also lets `wrangler types` name the Workflow's payload in `Env`.
export { MaintenanceWorkflow } from "@dynamicagents/gates-core/worker";

export default {
  async fetch(request, env, ctx) {
    return (
      (await gate.handle(request, env, ctx)) ??
      new Response("Not found", { status: 404 })
    );
  },
  scheduled: gate.scheduled
} satisfies ExportedHandler<Env>;
```

`gate.handle` serves the public JWKS, the agents' push callback
(`/a2a/notifications`) and the channel's built-in routes, and returns `null`
for anything else, which is the channel's ingress to route. `gate.scheduled`
runs the channel's own cron hook, then starts the Maintenance Workflow, which
the deployment binds as `MAINTENANCE_WORKFLOW` to class `MaintenanceWorkflow`.
The bindings core reads are `GateEnv` ([`src/contract/env.ts`](src/contract/env.ts)),
and the timing policy is `GateOptions`
([`src/contract/options.ts`](src/contract/options.ts)), with no defaults.

`createGate` throws a `GateSetupError` for a channel built against another
contract version (naming both), an invalid option, or a second install in one
isolate.

## Subpaths

| subpath                | what it is                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `.`                    | the channel contract: `defineChannel`, `ChannelAdapter`, the types                     |
| `./worker`             | `createGate`, `MaintenanceWorkflow`, and `channel()` / `gateOptions()`                 |
| `./auth`               | the gate's tokens and public JWKS, and the push-callback check                         |
| `./a2a`                | agent cards, endpoint and card verification, the A2A client, task views                |
| `./dispatch`           | sending a turn to an agent, joining, answering, timing out and cancelling its task     |
| `./notifications`      | the push callback and the delivery of a task's updates to the channel                  |
| `./hitl`               | the human-in-the-loop protocol, and a shown prompt's lifecycle (answer, close, expire) |
| `./storage`            | the drizzle schema and models of core's tables, and `recordVerifiedOrigin`             |
| `./routing`            | which agents a channel message wakes                                                   |
| `./testing`            | spec isolation only, see [Testing](#testing)                                           |
| `./testing/schema.sql` | the database a deploying gate's migrations produce, for `useStorageReset`              |

`./storage` ships schema, never migrations: the deploying gate owns its
D1 and its migration history. `recordVerifiedOrigin` pins the gate's
public origin, the issuer of every token core mints; call it only from a
request the channel has already authenticated.

## Testing

`./testing` is what a spec needs and a deployment never does. No runtime
subpath imports it.

| export                                     | for                                                                              |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| `testChannel`, `installTestChannel`        | an in-memory `ChannelAdapter` that records every call, optionally with built-ins |
| `TEST_GATE_OPTIONS`                        | a valid `GateOptions` for specs                                                  |
| `useStorageReset(sql)`, `schemaStatements` | wiping D1 and replaying a schema dump before each case of a file                 |
| `clearJwksCache`, `__resetGateForTests`    | module state a spec file's cases would otherwise share                           |

`./testing/schema.sql` is a dump of the database a deploying gate's
migrations produce (core's tables, a channel's directory tables, and the seeded
built-in rows), regenerated and diffed against those migrations by
slack-gate. A spec in workerd cannot read the host's files, so a harness
reads it on the Node side and binds it into the pool:

```ts
// vitest.config.ts
createRequire(import.meta.url).resolve(
  "@dynamicagents/gates-core/testing/schema.sql"
);
```

## Working on this package

```bash
npm install
npm run check   # peer ranges, comment paths, types, prettier, eslint, tsc, build, verify:exports
npm test        # vitest, inside real workerd
```

[`AGENTS.md`](AGENTS.md) has the rules for changing it.

## License

Apache-2.0
