# AGENTS.md: working in `@dynamicagents/gates-core`

The platform-agnostic core of a Dynamic Agents gate. It is consumed by
`@dynamicagents/gates-adapters`, whose subpaths are adapters, and by
`@dynamicagents/gates-builtins`, the built-in agents a gate hosts. A gate, such as
`slack-gate` (Looping AI's), installs all three.
[`README.md`](README.md) covers what the package is, how a gate is installed and
what each subpath holds. This file holds the rules for changing it.

Because this is a published npm package, most mistakes here fail at a
consumer's build or, worse, in a deployed gate. The rules below exist for
that reason.

**Read this with the workspace's `AGENTS.md`.** The rules that span the gate
repositories live one level up, in `dev-gates`: where a change goes, the
release order, and how a pull request is handled. A session started inside this
repository may never be shown it, because each repository is its own root.

---

## The adapter contract

Three words, one meaning each, in code and in prose:

- A **channel** is a place people post, known by its id: `channelId`, the admin
  channel.
- An **adapter** is the code that connects a gate to one messaging platform. A
  gate runs exactly one, as an agent runs exactly one harness.
- The **platform** is Slack or Teams itself: a user id is the platform's.

**Core never imports an adapter.** It reaches one only through `GateAdapter`
([`src/contract/adapter.ts`](src/contract/adapter.ts)), which the deploying
gate installs with `createGate`. The interface lives here because core is
the caller, the same way `AgentPlugin` lives in `@dynamicagents/agents-core`. The
`no-restricted-imports` rule in [`eslint.config.js`](eslint.config.js) holds the
boundary: no Slack SDK, no `slackify-markdown`, no `@dynamicagents/agents-core`, no
`@dynamicagents/gates-adapters` and no `@dynamicagents/gates-builtins`. A platform's
type reaching core would make every later adapter carry that platform's shape, and the
agent runtime here would tie the gate to the agent side's release train.

**A change to the published `GateAdapter` contract bumps `ADAPTER_CONTRACT_VERSION` and the minor.**
That covers the interface and every type it names (`AgentReply`, `HitlFormView`,
`PostedHitlForm`, the conversation refs), and what an adapter's ingress hands
core (`InboundTurn`, `InboundStop`).

- `createGate` asserts the version, so an adapter built against another contract
  fails at startup with a sentence naming both, instead of a missing method at
  the first message.
- On 0.x a minor is a hard break. gates-adapters declares this package as a peer
  inside one minor, so nobody picks up a new contract by accident: someone has
  to widen the range and notice why.
- gates-adapters writes the version it targets as a literal, in the adapter and
  in its own spec, so a bump here fails there, and at startup in a gate that
  pairs the two, until the adapter is updated.

**The contract is tested without a real adapter.** `testAdapter`
([`test/helpers/adapter.ts`](test/helpers/adapter.ts)) is an in-memory adapter, and
[`src/contract/conformance.spec.ts`](src/contract/conformance.spec.ts) drives dispatch, push,
delivery, the human-in-the-loop round trip, timeout, cancel and the built-in
paths through it. If a case there needs a platform's own type, the contract is
wrong.

---

## Invariants

### Trust anchors stay in core

The adapter answers questions about its platform. It never decides who may do
what, so each of these stays here even where the adapter supplies an input:

- **The channel is the permission.** A gate controls channels, not people:
  whoever can post in one may use the agents in it, answer their questions and
  stop their tasks, and whoever can post in the admin channel administers the
  gate. So core has no user table, no roles and no per-user check. A user is an
  id and a display name, kept as context: who the `<turn>` wrapper
  ([`src/dispatch/turn.ts`](src/dispatch/turn.ts)) says is speaking, whom a
  question mentions, who answered. Never allow or refuse anything by one.
- **The admin-channel check.** The deploying gate configures the admin channel by
  id (`GateOptions.adminChannelId`), and `isAdminChannel`
  ([`src/storage/configs.ts`](src/storage/configs.ts)) compares against that and
  nothing else. Never find it by name and never store it: a name can be taken by
  another channel, and a stored id is one something at runtime can move. The
  check is applied by routing
  ([`src/routing/resolve.ts`](src/routing/resolve.ts)) and again by dispatch
  before it asks the built-in host for the admin's identity. A continuation or a
  cancel aimed at the admin from another channel is refused here, whatever the
  built-in host would return.
- **Who reads the admin channel and direct messages.** Routing wakes only built-ins in
  either, so a row that attaches an agent there gives it nothing. The admin's tools
  refuse to write such a row, to tell the admin why, and routing does not count on them:
  a gate may bring built-ins of its own.
- **`isBuiltin` before any built-in identity.** Dispatch
  ([`src/dispatch/dispatch.ts`](src/dispatch/dispatch.ts)) decides a row is a
  built-in from its `kind` alone, before it consults `gateBuiltins()`. A
  remote row whose tenant names a built-in therefore goes over the network as a
  remote agent and never reaches the built-in's tools. The conformance spec has
  the case.
- **Which agents may be registered.** `verifyAgent`
  ([`src/agents/register.ts`](src/agents/register.ts)) refuses the gate's own host,
  where the built-ins live, and holds an agent to the key it was first registered
  with. The approved domains are checked again on every call to an agent and every
  key lookup, so withdrawing one takes effect at once. An admin's tools call these
  and decide none of it.
- **The gate's public origin.** It is the issuer of every token core mints, and the
  host of the keys agents check them with. The deploying gate configures it
  (`GateOptions.publicOrigin`). Never take it from a request and never store it:
  whoever could send the request, or write the row, would name the issuer.
- **Sanitising before storage.** Every string an agent wrote passes through
  `sanitizeAgentReply` ([`src/a2a/client.ts`](src/a2a/client.ts)), the
  adapter's `sanitize` followed by core's length cap, before any emptiness
  check and before it is stored, so what is stored is what is shown. A display
  name passes through `sanitize` too, on every write, and is put on one line. An
  adapter's `sanitize` must not cap length itself, or the cap applies twice.

### The life of a turn is core's

An adapter hands core a message or a stop
([`src/turns/receive.ts`](src/turns/receive.ts)), and everything after that is the
same on every platform, so it is here and no adapter repeats it:

- **`MessageWorkflow` and `CancelWorkflow`** ([`src/turns/`](src/turns/)) carry out one
  message and one stop: waking the agents, joining a task already open, recording
  and dispatching, the notices. A deadline's stop is a `CancelWorkflow` too.
- **The registry's alarm** settles what falls due
  ([`src/turns/due.ts`](src/turns/due.ts)): a task past its deadline, a reply the
  gate kept turning away, an expired prompt, a message whose agents are done. An
  object has one alarm, so every write that adds something due sets it for whatever
  is due first. It rings once a day at least, to drop old rows. There is no cron in
  core.
- **A task is found or recorded in one call.** `findOrCreateAgentTask` gives a message
  a task its agent already has, or a new one. A lookup and a write apart would let two
  messages that arrive together start two.
- **A message joins by thread, or by session.** By thread, it joins any open task, parked
  ones included. By session (one `contextId`), it joins only a task that is working and
  replies where the message's own would: an agent runs a busy session's messages as one,
  so a second task would be answered twice. A parked task's session is idle, so there the
  message is new work, with its own sign and its own deadline.
- **A stop is final where it is recorded.** `markAgentTaskCanceled` ends the row
  before any agent is asked, so a reply, an acceptance or a retry that lands later
  finds the task over. The stop itself is kept too (`src/storage/stops.ts`), so a
  message stopped before it had a task is given none.
- **`workStarted` and `workEnded` are repeatable.** The registry remembers which
  messages show work (`src/storage/working-messages.ts`) and asks again until
  taking it off has worked, so an adapter must read "already so" as done.

### Workflow step names and shapes are frozen

A Workflow instance in flight across a deploy resumes on the new code and
replays its completed steps from their cached outputs. So a step's name, its
return shape and the Workflow's params do not change: renaming a step or
reshaping its output breaks every instance in flight at that deploy.

That reaches past the Workflows' own files. `MessageWorkflow` and
`CancelWorkflow` cache what routing, dispatch and storage return, such as a
`ResolvedTarget`, a `DispatchResult` and the task rows, so those shapes are frozen
too, and so are the shapes an adapter's own Workflows cache. No spec replays an old
release's outputs on the current code, so nothing fails when one of them changes:
check each edit to a step against the release before it.

### Wire literals are pinned

The values core puts on the wire are state on the other side of it: a remote
agent keys its dedupe on the `messageId`, its memory on the `contextId`, and
echoes the push `token` back. [`src/dispatch/wire-literals.spec.ts`](src/dispatch/wire-literals.spec.ts)
writes each one out as a literal, through the exported paths that send it, and
[`src/auth/wire-contract.spec.ts`](src/auth/wire-contract.spec.ts) pins the
token both sides verify. Update them by hand, and only as part of a deliberate
wire change: a change there re-keys every remote agent. The names both sides
spell identically belong to `@dynamicagents/g2a-protocol`, not here.

### A default is a deployed gate's value

A gate states `hitlTtlSeconds`, `defaultTaskDeadlineSeconds`, `taskRetentionSeconds` and
`defaultContextScope` only to change them, and runs on `GATE_OPTION_DEFAULTS`
([`src/contract/options.ts`](src/contract/options.ts)) for the rest. So changing a default
changes every deployed gate that never stated it, at its next update, with nobody there
deciding so and no build naming it. **That is a minor**, and its pull request's title says
which default moved. [`src/contract/adapter.spec.ts`](src/contract/adapter.spec.ts) writes
each value out as a literal, so none moves unnoticed.

A default is filled in once, as the gate is installed. What core, the built-ins and an
adapter's `checkOptions` read is `Required<GateOptions>`, so nothing after that decides what
an absent option means.

### The registry's tables are live data

Everything core keeps is in one Durable Object per gate, `GateRegistry`
([`src/storage/registry.ts`](src/storage/registry.ts)), and every deployed gate
holds one, with its rows, across every version of this package. Each module of
`src/storage/` owns its tables: a ledger class with their SQL, and the exported
functions that reach it. There is no ORM, no shared schema module and no
migration a deployment runs.

- **A table changes by a new step, never by an edited one.** Each ledger lists
  its steps, and `applySteps` ([`src/storage/tables.ts`](src/storage/tables.ts))
  runs the ones an object has not run as it starts. A released step has already
  run in every gate, so editing it changes nothing there and leaves a new gate
  different from the old ones.
- **A step leaves the tables usable by the release before it.** Old and new code
  overlap during a deploy, and a rollback runs the old code on the new tables.
- **An RPC method is not removed or renamed in the release that stops calling
  it**, for the same overlap: the old Worker still calls it.
- **A row's shape is frozen**, as the section above says, and its properties are its
  columns' names in camelCase (`sqlOf`). So a column that is renamed is still
  selected `AS` its old name.
- **What a row owns goes with it, by foreign key.** Deleting an agent deletes its
  channels and tasks, and deleting a task its prompts, so a table that hangs off one
  of these says `ON DELETE CASCADE` and nothing else has to remember it.
- **A storage call is not retried here.** Many answer whether this caller was the
  one to make the write, and a retry of one that had committed answers no.
  [`src/storage/stub.ts`](src/storage/stub.ts) has the rest.
- **Core keeps what every channel has: an id and, for most, a name.** The names are
  [`src/storage/channels.ts`](src/storage/channels.ts), saved by the adapter
  package, which is the one that can list them. A name is a label, so nothing is
  found by one, and a channel without one is shown by its id.
- **What else an adapter keeps is values, not tables.** It saves its users' names, say,
  with `saveAdapterValues` ([`src/storage/configs.ts`](src/storage/configs.ts)): text
  under keys of its own, which core stores and never reads. The `adapter:` prefix keeps
  those keys apart from core's, so an adapter cannot approve a domain with one. An
  adapter has no Durable Object, so a gate binds one, whatever its adapter.

One object is one thread. That is enough because a gate serves one workspace and
each call is a few indexed statements. A gate that outgrew it would move tasks
and prompts to an object per channel, behind the same exported functions.

---

## Never name a consumer's `Env`

Core reads its bindings through `GateEnv`
([`src/contract/env.ts`](src/contract/env.ts)), declared structurally, and the
deploying gate's generated `Env` satisfies it. The ambient `Env` here is
generated empty (`wrangler types --include-env=false`), and
[`src/worker/env.ts`](src/worker/env.ts) is the one place the isolate's `env`
is narrowed. Specs read bindings through `test/helpers/env.ts` rather than
widening the ambient type, which would let a stray `env.GATE_REGISTRY` in `src/`
typecheck. The adapter and the deployment's built-in host read their own credentials
from the `env` core passes them, so `GateEnv` never grows those bindings.

---

## Publishing constraints

**Development lands on `main`, and a release is a PR that bumps the version.**
A merge without a bump ships nothing. A version bump reaching `main` is what
ships it: on the first green Test run for a commit carrying that version,
[`.github/workflows/release.yml`](.github/workflows/release.yml) calls the
train's release protocol, devkit's `.github/workflows/npm-release.yml`,
which publishes over OIDC and only then cuts the tag.

**An export is a promise, so each is written by name and has a caller outside.** A
subpath is for one caller: an adapter's ingress, the built-in agents, the entry module.
Nothing is exported because it might be useful, and what only a spec calls is exported
from `./testing`. Core's own modules and specs import each other's files, never a
subpath's `index.ts`.

`prepare` builds, which is what lets a consumer depend on this package by git
ref while a change is unreleased; `husky || true` because husky exits non-zero
outside a git checkout. The order the gate packages release in is the
workspace's `AGENTS.md`.

---

## Working here

```bash
npm run check   # peer ranges, comment paths, types:check, prettier, eslint, tsc, build, verify:exports
npm test        # vitest, inside real workerd
npm run types   # regenerate worker-configuration.d.ts, then commit it
```

Run `check`, not only `test`: vitest transpiles specs without typechecking
them. `check` ends with `verify:exports`, which fails a subpath whose built
graph reaches a file that never emitted or a package this one does not
declare. `./testing` is exempt from the runtime-realm rule in
[`devkit.config.mjs`](devkit.config.mjs) because it is the spec harness, and no
runtime subpath may import it.

Specs live next to the code they test (`src/**/*.spec.ts`) and run inside
workerd. One about a scenario rather than a single module is named for the
scenario, in the folder whose behaviour it drives. `test/` holds no specs, only
what they share: `wrangler.jsonc` and `test/worker.ts` exist only to give the
pool its bindings, and `test/helpers/` holds the fixtures.
[`test/setup.ts`](test/setup.ts) clears the JWKS cache and uninstalls the gate
before every case. A spec that touches storage calls `useStorageReset()` itself.

Order the exported functions of a storage model (`src/storage/`) in CRUD
sequence: create, read, update, delete. An upsert counts as a create. Helpers
that delegate to a CRUD function follow their own grouping, after the CRUD
operations.

A path a comment names is checked by `npm run verify:references`, from the
`@dynamicagents/devkit` devDependency. A path into another repository is not
checkable from this checkout, so name that module in prose instead.

---

## Next candidates, not done here

Each is a design of its own, recorded so it is not rediscovered:

- **Human-in-the-loop forms scoped by `(token, requestId)`.** A form is keyed by
  the agent-chosen `requestId` alone, and an answer is not checked against the
  channel the prompt was shown in. Scoping the form to its task's token, and
  checking the answering channel, closes both.
- **local-gatekeeper on gates-core.** Core runs only inside a Worker. Running
  it on Node needs a home for the registry's ledgers and its alarm other than a
  Durable Object, durable steps other than Workflows, and a Node answer for the
  SSRF policy outbound agent endpoints are checked against
  ([`src/a2a/endpoint.ts`](src/a2a/endpoint.ts)).
