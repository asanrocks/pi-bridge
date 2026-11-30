# Component Boundaries

pi-bridge is one package that runs in three environments: a pure module graph
both halves share, a Node daemon, and a browser client. Which piece of code
belongs where is not decided by "which layer is it in". Three questions decide
it, and each is enforced by a different mechanism: who owns an invariant, where
an instance runs, and what carries bytes between placements.

architecture.md §3 holds the layer diagram and each component's behavior, and
`scripts/bridge-manifest.mjs` holds the mechanical form of the component
decisions — the exact file allowances, the public entries, the sanctioned test
doors — which is what the gates read. This document states the rule those tables
implement, the placement of every area, and the crossings the component tables
do not cover.

## 1. The three questions

| Question | Decides | Criterion | Enforced by |
| --- | --- | --- | --- |
| Who owns this invariant? | The values, the pure transitions, the effect seams it requires, its public entry | One body of code may write it; every other reader takes a value or a read-only observation | the component's `index.ts` and `contract.ts`, and `scripts/check-bridge-doors.mjs` over the manifest |
| Where does an instance run? | Its adapter, its lifetime, the effects it may perform | The environment must be able to honour every import the module makes | the environment's TypeScript project (`tsconfig.{core,viewmodel,model,host,shell}.json`, `web/tsconfig.json`): a placement is a project reference, so an import it may not honour is `TS6307`. `scripts/check-bridge-layers.mjs` holds the projects' shape, and `scripts/check-bridge-boundaries.mjs` the aggregate rule and the door table |
| What crosses between placements? | One contract, one encoding, one decoder | A placement hands over bytes and receives bytes; it never holds the other's object | the ingress decoder named in §4; nothing re-checks past it |

The two failures this prevents are reciprocal. A duplicated declaration appears
when a placement cannot reach a value and restates it — the component's door was
in the wrong place, or a pure value was left in an environment. A lost invariant
appears when a placement reaches a runtime object, performs an effect the owner
did not decide, and writes state the owner believes it controls.

## 2. Components: one owner, one door

Columns: the layer the component compiles in; the invariant it alone may write;
what it publishes (its runtime entry `index.ts`, its type-only `contract.ts`
where it has one); and the outside world it may name. "Document", "Session
runtime", "Session storage", and the rest are the manifest's names, so a
disagreement with `scripts/bridge-manifest.mjs` is a bug in whichever changed
first.

| Component | Layer | Owns | Publishes | May name |
| --- | --- | --- | --- | --- |
| Document | core | the canonical Document, the Entry and Patch model, the path grammar, and every pure transformation over them | `index.ts`, `contract.ts` | nothing |
| Entry projection | core | pi's entry list and live events as the Document's two inputs; `ord`, sealing, and the persisted-entry boundary | `index.ts`, `contract.ts` | Document; `pi-coding-agent` |
| Replication | core | the client replica (its state, the one frame admission a transport asks for, and the pull reply's admission), initial-sync planning and cursor validation, lazy demand, cache projection policy with its injected store seam | `index.ts`, `contract.ts` | Document; Entry projection; Protocol (`contract.ts` only) |
| Protocol | core | the request, reply, and push envelopes, their wire values and schemas, the reply decoders, transport compaction, and the browser's typed RPC client | `index.ts`, `contract.ts` | Document (`contract.ts`); Replication; `build-identity.ts`; `typebox` |
| ViewModel | viewmodel | the Document's projection into turns, actions, git observations, sibling navigation, and pull requests | `index.ts`, `contract.ts` | Document; `agent-contract.ts`, `git-stamp.ts`, `recovery.ts`; Protocol (`contract.ts`) |
| Session runtime | host | one Activation: the pi runtime, the canonical Document's publication, command admission, observations, and disposal | `index.ts`, `contract.ts` | core; Agent control (`contract.ts`); Git stamps; pi packages |
| Git stamps | host | the repository-identity observation seam for one Session runtime, from the serialized queue to the terminal drain | `index.ts`, `contract.ts` | `core/git-stamp.ts`; `lifecycle-scope.ts`; `pi-coding-agent` |
| Agent control | host | the collaboration tool surface: the live agent tree, its capacity, wait, and residency policies, the task-path grammar, the role briefs | `index.ts`, `contract.ts` | core; `typebox`; `pi-coding-agent` |
| Session listings | host | what a Session is in a listing: the durable placement store, a Project's history rows, and the Worker's queue materialization | `index.ts`, `contract.ts` | core; Session runtime; Session storage; Worker (`contract.ts`); `preview.ts` |
| Repository reads | host | the bounded git and filesystem read surface behind the attachment-free verbs | `index.ts`, `contract.ts` | core |
| Session storage | host | Project configuration and the Session filesystem: stems, containment after symlink resolution, address reservation, the trash subtree, the directory claim | `index.ts`, `contract.ts` | `path-containment.ts`; `pi-coding-agent` |
| Worker | host | everything that executes: Projects, the Activation registry, pi runtimes, the model catalogue, settings, and the read surface | `index.ts`, `contract.ts` | core, `version.ts`; Session runtime, Agent control, Session listings, Repository reads, Session storage; `lifecycle-scope.ts`, `model-visibility.ts`, `process-title.ts`, `session-commands.ts`, `settings.ts`; `typebox`, `ws` |
| Transport | host | one WebSocket: the attachment, the RPC demux, initial-sync ordering, and the admission of one client frame | `index.ts`, `contract.ts` | core; Worker (`contract.ts`); `lifecycle-scope.ts`, `logger.ts`, `session-commands.ts`; `ws` |
| Queue publication | host | one registration's queue slice, its version and revision, and the single publication timer | `index.ts`, `contract.ts` | core |
| Daemon info | host | the daemon aggregate, its revision, the serialized read, and the coalescing push | `index.ts`, `contract.ts` | core |
| Worker routing | host | the accepted registrations and the Project → registration join | `index.ts`, `contract.ts` | core; Worker |
| Browser Session | web | browser Session selection: the intent, the staged candidate, the committed attachment, the pull drain, and cache write-through | `index.ts`, `contract.ts` | Document; Replication; Protocol (`contract.ts`); `core/command-spec.ts`, `reactor.ts` |
| Browser state | web | the store's slices — Documents, addresses, queue, draft, UI — behind one page-global instance that only its setters write | `index.ts`, `react.ts` | model door; `core/build-identity.ts`; Document and Protocol contracts; Protocol entry; `infra/lib/`; `react`, `zustand` |
| Browser transport | web | the socket, the boot policy, RPC calls, and push routing into the store | `index.ts` | model door; `infra/lib/`, `infra/persist/`, `infra/session/`, `infra/state/`; `react` |
| Browser persistence | web | the address index and the entry cache adapters | `index.ts` | model door; `infra/lib/` |

A component's `contract.ts` is type-only, so a consumer that names a seam does
not reach the implementation behind it. That is what keeps the composition
graph acyclic: Replication names Protocol's envelopes without reaching the
client that composes Replication ([ADR 25](adr/0025-component-doors-and-the-compiler.md)
has the cycle this closes).

## 3. Placements: where an instance runs

A component is a module; a placement is an instance. The same module can serve
two placements, and an instance never crosses one.

| Area | Kind | Where its instances run |
| --- | --- | --- |
| Document, Entry projection, ViewModel | pure module | compiled into both environments; the canonical Document is owned by the Session runtime, a browser replica is held by Replication, and Entry projection/ViewModel remain pure derivations |
| Replication | pure module | the browser only — the `DocumentMirror` inside `BridgeClient`. The daemon holds the canonical Document, never a replica |
| Protocol | pure module | wire values and types are used by the browser's `BridgeClient` and the daemon's Connection; `decode.ts` is the Transport placement's server ingress, not a Protocol instance |
| Session runtime | Node adapter | one per open Session (its Activation), inside a Worker process |
| Worker | component and deployment seam | `worker-host.ts` produces one: in the daemon's process, as a spawned child, or connected to a running one |
| Session storage, Session listings, Repository reads, Git stamps, Agent control | Node adapter | the Worker process |
| Transport, Queue publication, Daemon info, Worker routing | Node adapter | the daemon process |
| Browser Session | browser adapter | one per application instance, released by its last React owner |
| Browser state, Browser transport, Browser persistence | browser adapter | one per page |

The placement decides the effects, not the rules. A Worker's `spawn` and
`in-process` modes are the same component behind the same contract, so no
caller branches on locality; a browser and a daemon cannot share a runtime, a
lifetime, or an admission, only the values in §2's pure rows.

## 4. Crossings: bytes, never references

A crossing exists wherever two placements exchange data they must not link
through: a process boundary, or a durable store one of them writes and the
other reads. Each has one contract, one encoding, and one decoder that turns
bytes into a typed value; every seam past that decoder takes the typed value and
re-checks nothing.

### Process boundaries

| Boundary | Transport | Contract | Encoding | Admitted by | Ownership it carries |
| --- | --- | --- | --- | --- | --- |
| Browser ↔ Daemon | WebSocket upgrade on the same listener that serves the pages | `core/protocol/contract.ts` | the schemas `core/protocol/wire-schema.ts` compiles from `wire-values.ts`, `wire-verbs.ts`, and `wire-pushes.ts`; `compact-codec.ts` on the live path | server: `host/transport/decode.ts`; client: the reply decoders and the push kinds in `core/protocol/` | the attachment `generation`, a creation's `operationId`, the committed `SessionRef` |
| Daemon ↔ Worker | a Unix socket (`daemon-socket.ts`) or a Windows named pipe, on a Worker the daemon spawned, connected to, or hosts | `host/worker/contract.ts` | `worker-protocol.ts`, with the shapes `worker-schema.ts` declares and `worker-schema-conformance.ts` holds to the contract | `worker-client.ts` on the daemon side, `worker-server.ts` on the Worker side | the registration's incarnation and generation, the Session target, the `observationId` |
| Worker ↔ git | a spawned child process, bounded by a deadline and a byte cap | `host/repository/git.ts` | the invocation's stdout | the reader that owns the spawn | none: one bounded call, no stream |

A refusal is the one value both process boundaries carry unchanged:
`{ kind, message }` from `core/protocol/failure.ts`, in
`RpcFailureReplySchema` and `WorkerReplySchema` alike. One vocabulary means a
refusal is not restated at each hop between them — the Daemon forwards a
Worker's kind to the page — and a caller branches on the kind rather than on
prose ([core protocol](core/protocol.md), "Refusals"). The words stay with the
site that refused.

Two rules follow from the table and are not restated per row.

- A frame carries values and opaque ids. A runtime, a socket, a Manager, an
  Activation record, a filesystem handle, or a registry object is inexpressible
  on it rather than refused at run time, which is why the Worker contract is the
  component's `contract.ts` and not its entry.
- The ownership in the last column is what makes a late message harmless: a
  frame names the attachment, the registration, or the observation whose stream
  it belongs to, so a reader compares an identifier it already holds instead of
  asking "is this still current?" (architecture.md §7).

### Durable stores

| Store | Written by | Read by | Decoder |
| --- | --- | --- | --- |
| `<sessionDir>/<stem>.jsonl` | pi, through the Session runtime | pi's `SessionManager`; the address is validated by `host/storage/addressing.ts` | pi's, not the bridge's: the bridge validates the address and never re-parses the entries |
| `<sessionDir>/.pi-bridge/locations.json` (version 3; a pre-locations `states.json` v1 is migrated on load) | Session listings | Session listings, at start and on load | the listings component: a record is taken only when every field is present, and a `states.json` that will not read or migrate is reported and its placements ignored |
| IndexedDB `pi-bridge-cache`, stores `entries` and `sessions` | Browser persistence, through the Session component's write-through | Browser persistence, at boot | `decodeCacheRecord` and `decodeCacheRecords` (`core/protocol/cache-record.ts`), keyed by `(sessionId, ord)`; a record that does not decode is dropped |
| `<sessionDir>/.pi-bridge.lock` | Session storage, one claim per distinct Session directory | a second Worker, before it serves | a record is taken only when its pid, host, token, and timestamp are present; an unreadable record counts as held, and a same-host record with a dead pid is stale |

A store's contents are not an authority over live state. The cache is
disposable, the location record is the durable half of a placement, and the
Session file is pi's. Correctness comes from the owner: a client's cache can be
absent, corrupt, or stale and every form of that changes only how much is
re-sent.

## 5. Effects enter through seams

A shared module may not perform an effect. It declares the seam beside the
values it owns and the placement supplies the implementation:
`GitStampExtensionBundle`, `AgentToolProvider`, `SessionObserver`, and the
replication store seam are all of this shape, and a new one follows it rather
than inventing a callback.

A seam carries authority, not only data. The browser is handed the replica and
the pull path, not a mutation surface it cannot legally call; a Session runtime
is handed the agent tools, not the tree. A seam whose verb would reach another
placement's runtime is not expressible, which is stronger than refusing it
later.

## 6. Derivation, not transcription

A declaration that adds no policy is derived from the one that does. The command
set is declared once, and a placement's method type, handler table, and reply
type are mapped over it, so a command with no implementation is a compile error
at the boundary that owes it. The browser wire follows the same rule: each verb's
payload and reply are `Static` of the schema that admits them
(`core/protocol/wire-verbs.ts`), so the type a handler reads and the check that
admitted the frame are one declaration.

The corollary diagnoses the most common boundary mistake: **a door that forces a
second expression of a value is a misplaced door.** When a consumer must restate
a shape to get through an entry — a stripped projection with no schema, a
hand-written validator beside a schema, a local copy of an address — the value
belongs on the shared side. Moving it there deletes the copy instead of
documenting it.

The one exception is a projection that genuinely carries different content: a
cache record is sealed-only and keyed by position, a wire entry carries both
lifecycle forms and nulls its lazy fields. Such a projection states one
conversion (`model → projection`, and the inverse where it is needed) and
derives its type from that schema, rather than restating the model field by
field.

## 7. What the compiler holds, and what a gate holds

Every placement is a TypeScript project, and a placement reaches another only
by project reference: `tsconfig.host.json` references `core` and `viewmodel`,
`tsconfig.shell.json` adds `model` and `host`, and `web/tsconfig.json`
references `model` alone. A file outside those references is not "unlisted", it
is out of reach (`TS6307`), which is what makes the environment boundary a
property of the code rather than of a scan.

The browser project needed three things cleared before it could be composite,
and each is now a stated decision in [ADR 26](adr/0026-logical-components-and-physical-deployment.md)
under "What remains gate-enforced": a `.ts`/`.tsx` pair that `include` collapses
to one file (`store.ts` and `store.tsx`, named by `files`), `paths` that
resolved another package's sources, and the inherited
`rewriteRelativeImportExtensions` on imports into a referenced project. The cost
is that a reference is consumed through declarations, so `check:bridge-web`
builds the shared model (`tsc -b tsconfig.model.json`) before it type-checks the
browser; the package split in stage 3 turns that build into an ordinary package
dependency.

Each gate holds one rule, and no gate holds two:

| Gate | The rule only it holds |
| --- | --- |
| `scripts/check-bridge-layers.mjs` | the projects partition every source file exactly once, reference only lower layers, list each package entry under its own environment, and their `mayImport` equals those references; the browser project is composite, references the model alone, and lists all of `web/src` |
| `scripts/check-bridge-boundaries.mjs` | the aggregate rule over the browser's imports (it may name the model door, not `core/index.ts`), the layer direction over files no component owns, the manifest's structure, the sanctioned test doors, and each declared re-export. Its direction rule is the table's one mirror: `npm run check` compiles no layer project, so for `src/` the scan is the only check-time enforcement, and for the browser's edge it repeats what `TS6307` already refuses |
| `scripts/check-bridge-doors.mjs` | no production import of a private component file, in every specifier form, and that every declared entry is a file in its directory |
| `scripts/check-bridge-doc-refs.mjs` | every document citation and section qualifier resolves |

A gate is not a substitute for the decision. A rule that a table can state but
the code cannot express is a rule that will be restated by the next consumer;
the fix is a move across the boundary, not one more scan.

## 8. Adding an area

1. Decide the kind. An invariant no other body may write is a component. A
   runtime-dependent implementation of one is a placement. Bytes between two
   placements are a crossing.
2. Give the component one entry and, where it has a seam, one type-only
   contract; add it to `scripts/bridge-manifest.mjs` in the same change.
3. If it crosses a process boundary, name the contract, the encoding, and the
   decoder, and put the decoder at ingress only.
4. If it reaches disk or IndexedDB, name the decoder and what makes a record
   unusable.
5. Update the owning doc: `core/` in [data model](core/data-model.md),
   [protocol](core/protocol.md), and [sync](core/sync.md); `host/` in
   [runtime](host/runtime.md) and [git stamps](host/git-stamps.md); the browser
   in [web architecture](web/architecture.md) and [design](web/design.md).
   Words are the [glossary](glossary.md)'s.
