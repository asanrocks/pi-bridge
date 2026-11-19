# ADR 24: Compiler-Visible Component Boundaries

**Status:** Implemented.

## Context

`src/` is one TypeScript program over four layers (`core`, `viewmodel`,
`host`) plus the web client under `web/src/`. The layering is a real design —
`architecture.md §3` names what each component owns — but nothing in the module
system expresses it. Every layer imports its neighbours through source-relative
paths, so an illegal import is only a rule, not a resolution error.

Three costs follow, all measurable today:

1. **Each layer restates its neighbour's interface.** Adding one session verb
   edits about fourteen files: the wire contract, the socket decoder, the reply
   decoder, the transport verb table, `DaemonVerbs`, the daemon implementation,
   `WorkerService`, the worker request union, the worker client, the worker
   server, the target-command surface, the actor's admission, the Manager, and
   the browser client. Most of those edits restate a payload the layer above
   already declared.
2. **Five data boundaries are maintained independently.** The browser request
   decoder (`src/host/transport/decode.ts`), the reply decoders
   (`src/core/protocol/replies.ts`), the cache reader
   (`src/core/replication/cache.ts`), the worker frame parser
   (`src/host/worker/worker-protocol.ts`), and the projection boundary
   (`src/core/projection/convert.ts`) each maintain a separate data contract.
   The first four validate or narrow untrusted wire/storage values; the
   projection maps pi's `SessionEntry` values into the bridge model and relies
   on assertions where its input types do not express the decided invariant.
   A field or invariant added to one boundary is invisible to the rest until a
   test notices.
3. **The rules that do exist cannot be enforced by the compiler.** They are
   checked by `scripts/check-bridge-boundaries.mjs`, which parses imports and
   compares them with a component table. It is thorough, and it is roughly
   1,250 lines of bespoke analysis standing in for a linker.

What already works and must survive this change:

- The component table itself: every component names its public entries
  (`index.ts`, type-only `contract.ts`), the modules those entries may wrap, its
  sanctioned test doors, and its exhaustive outside world.
- Type-only contract doors. `src/core/protocol/contract.ts`,
  `src/host/transport/contract.ts`, and `src/host/worker/contract.ts` already
  let a consumer name a seam without reaching the implementation behind it —
  which is what keeps Replication from closing a runtime cycle through the
  client.
- `WorkerService` is already a values-and-opaque-ids seam, so an in-process
  Worker and a socket Worker are genuinely interchangeable.
- The RPC maps (`RpcVerb`, `RpcRequestFor<V>`, `RpcReplyFor<V>`,
  `VerbHandlerFor<V>`, `RpcVerbDrift`) already correlate a handler with its own
  payload and reply, so a verb table is the natural next step rather than a new
  abstraction.
- `src/core/reactor.ts` and `src/host/lifecycle-scope.ts` are reusable
  ownership primitives; the host has not converged on one of them yet.

## Decision

Make the existing boundary design compiler-visible, then derive runtime
validation from the same declarations, and only then split the two files that
today hold most of the host's implicit state.

The order is deliberate. A split performed before the boundaries are
compiler-visible produces more files that still share one implicit state, which
is the shape `web/src/infra/session/` already shows: twenty files that
re-declare one contract. A split performed after it moves one owner at a time
behind a contract the compiler can check.

Nine commits, each of which compiles and leaves the suite green:

| # | Commit | Acceptance criteria |
| --- | --- | --- |
| 1 | `docs(bridge): define compiler boundary plan` | This record and one current-truth paragraph in `architecture.md §3`. No behavior change. `check:bridge-doc-refs` passes. |
| 2 | `build(bridge): add internal project boundaries` | Per-layer TypeScript projects (`core`, `viewmodel`, `host`) with declaration output and references; the existing graph still compiles; no emitted runtime change. `tsc -b packages/bridge/tsconfig.build.json` passes and enforces the project graph. The repository's existing root `tsc --noEmit` still compiles bridge sources as one program, so the boundary gate remains authoritative there until commit 3 maps cross-layer imports to project declarations. |
| 3 | `refactor(bridge): close core and viewmodel surfaces` | Cross-layer imports resolve through the layer projects, while component-private-file and public-entry rules remain enforced by the boundary gate. Cross-layer and cross-component dependencies name exact public files; intentionally shared package-local leaves remain explicit directory allowances. Each layer declares the root modules that form its surface, so a new `core/*.ts` cannot become importable by existing consumers. `core` imports nothing from `viewmodel` or `host`; `viewmodel` imports only `core`; neither reaches `node:*`; no allowlist widened. |
| 4 | `refactor(bridge): narrow host capability contracts` | Session commands, observations, listings, repository reads, and lifecycle are named as separate capabilities instead of one broad service. Consumers stop importing `manager.ts`, `daemon.ts`, and worker internals. Behavior unchanged; focused host tests pass. |
| 5 | `feat(bridge): add bridge-owned protocol schemas` | The browser wire's values, verb payloads, replies, and pushes are declared once in `core/protocol/wire-schema.ts` (one flat public module, split by file inside it), and the Daemon↔Worker frames in `host/worker/worker-schema.ts`, because `core` may not name a Worker. `wire-conformance.ts` and `worker-schema-conformance.ts` prove at compile time that each schema is the published interface, naming the deliberate narrowings (a thinking level's fixed set, an acknowledgement's literal `ok: true`). Objects are closed, so an admitted frame is exactly the declared shape. Malformed-frame tests cover missing discriminators, wrong payload types, unknown variants, and the entry lifecycle invariant. |
| 6 | `refactor(bridge): migrate browser RPC validation` | Socket decode, reply decode, and the client's reply envelope read the shared schemas; `replies.ts` keeps only the checks a schema cannot state (a creation reply's non-empty operation id, a refused pull's host words, a snapshot's kind, a credential's kind). Diagnostics name the failing path. Adding a verb edits one declaration plus its wiring. Every frame is checked in the direction it crosses, pushes included, before the mirror or a listener sees it; the cost is the frame's own size (a Document-bearing replace measures 5 ms at 50 entries and 35 ms at 500) and is accepted rather than skipped, while `test/suite/wire-producer.test.ts` adds drift detection against the real producers. An undeclared property is now refused instead of dropped, in requests, replies, refusals, and pushes alike — a deliberate protocol change (see `core/protocol.md`). |
| 7 | `refactor(bridge): migrate worker wire validation` | Worker client, server, socket probe, and frame parser read the same schemas, so an invalid remote frame is refused before dispatch. `WorkerService` stays the semantic boundary and keeps no encoding knowledge. Worker lifecycle tests pass. |
| 8 | `investigate(bridge): establish lifecycle ownership model` | Concluded without a merge: the reactor and the scope share the five admission/drain guarantees but differ load-bearingly (state ownership, epoch supersede, per-caller result), so the Connection transitions, worker settings mutations, git-stamp observations, and actor mutation line keep the scope while the browser navigation actor keeps the reactor. The criterion lives in `architecture.md §Ownership primitives`; the worker link and server keep their own terminal flags because their state is heterogeneous and their ordering is already asserted by tests. |
| 9 | `refactor(bridge): split daemon and session runtime by ownership` | The Daemon's three stateful halves left the socket object as their own components — `host/worker-routing/` (accepted registrations, the Project table, the path owner, the live queue query), `host/queue-publication/` (slices, versions, published baseline, revision, one timer), and `host/daemon-info/` (revision, serialized read, coalescing push) — each with one contract and no reach into another's state. In `session-runtime/`, the runtime activity owner (`activity.ts`) took the phase word and the in-flight anchors with their two clocks; the Document, the projection, and the mutation line stay one owner by decision. Session, transport, worker, queue, and daemon-info tests pass; `npm run check` stays clean. |

### Ownership seams established for commit 9

The investigation mapped the state each of the two large files holds, so the
split moves owners rather than lines. In `manager.ts` the seams are: the
canonical Document and patch emission (`emitPatch`, `patchListeners`); pi
event reconciliation (`projection`, `processEvent`, `runtimeStatusOps`,
`trackActivity`, and the phase and in-flight tool maps); refresh and recovery
(`refresh`, `boundaryReconcile`, `recoverableTurnKindOf`, `recoveryRun`,
`runOutcome`); the fan-out registries (settled, activity, input, compacted,
connections); the command surface the actor already wraps, plus its mutation
line; and teardown (`dispose`, `disposed`, `stopping`). In `daemon.ts` they
are: Connection attachment and routing; the Worker registry and its
registration lifecycle; queue publication (its tables, revision, and
scheduler); the daemon-info aggregate (revision, serialization tail,
coalescing); the HTTP and WebSocket server with asset serving; the
attachment-free query verbs; and the daemon-global credential services.

Each seam names one owner, one terminal operation, and the capability
contract it exposes — the ones commit 4 already separated. `manager.ts` is not
split along its private helpers: the mutation line, the projection, and the
Document stay one owner because they share the Document the projection writes
and the mutation line reads.

The wave is done when all of the following hold:

- adding a protocol verb changes one schema or contract declaration plus its
  implementation wiring, with no hand-written decode, reply, or worker-union
  edit;
- an illegal layer import fails type checking before the boundary gate runs;
  component-private-file and public-entry violations remain boundary-gate
  failures until that rule is compiler-visible;
- `core` and `viewmodel` compile without Node or DOM types;
- malformed WebSocket and worker input is refused at the trust boundary;
- no component outside `host/session-runtime/` and `host/worker/` names
  `manager.ts`, `daemon.ts`, or a worker implementation file.

## What the boundary gate keeps

Project references enforce resolution, direction, and the absence of `node:*`
in browser-safe layers. They do not express:

- that every immediate subdirectory of `src/core/`, `src/host/`, and
  `web/src/infra/` is a declared component;
- that a test may reach exactly one sanctioned door;
- that a wrapping entry may re-export only the modules its component declared
  (`exportedModules`), so an implementation file cannot become public by being
  added to a barrel, and a renamed module fails instead of leaving a stale
  allowance;
- that a DOM-free entry may not re-export a `.tsx` module;
- the documentation, styling-token, and icon contracts.

Those stay with `scripts/check-bridge-boundaries.mjs`,
`scripts/check-bridge-doc-refs.mjs`, and their siblings. During the migration
the gate remains authoritative for the doors it already checks, and every
narrowing of a TypeScript project must be matched by a narrowing of the table,
so the two mechanisms agree while both exist.

The composite projects themselves are checked in two ways, because the full
type check and a build-free gate need different things.
`tsc -b packages/bridge/tsconfig.build.json` builds each project against the
`pi-*` declarations and reports TS6307 for a file that belongs to another
project; that is what the build and the editor run. `npm run check` must not
require a build, so it runs `scripts/check-bridge-layers.mjs` instead: the
script reads the same configs with `tsc --showConfig` and fails when the
partition stops enforcing anything — a file claimed by two projects, a source
file no project lists, a reference to a layer that is not below, a project
without `composite`, or a `pi-*` path that reaches sources. The resolution
error itself is proven on a two-project fixture by
`scripts/check-bridge-layers.test.mjs`, so the mechanism is tested even when no
`dist/` exists.

## Notes from the schema slice (5)

Two decisions were made while implementing the row above, and this record keeps
them because they are not obvious from the code:

- **Placement is per owner, not one module.** A Worker frame carries Project
  configuration, observation ids, and runtime envelopes; putting it in `core`
  would have made the browser-safe layer name a Worker, which the layer rule
  forbids and the design depends on. The value schemas (Document, entries,
  patches, listings) are shared, so both wires compile from one declaration of
  the data even though each wire owns its envelopes.
- **Two entry properties changed spelling.** `LabelEntryBody.label` and
  `SessionInfoEntryBody.name` were `string | undefined`; they are now optional.
  `undefined` has no wire form — JSON omits the key — so the two spellings
  disagreed about whether the property may be absent, which is exactly the
  question a patch, a cache record, and a decoder each have to answer. Optional
  is the spelling both agree on, and it is what lets every entry variant be held
  exactly rather than approximately.

## Notes from the ownership slice (9)

What moved, and what deliberately did not:

- **The Daemon keeps sockets, not state.** Routing, queue publication, and the
  daemon aggregate are separate components with one contract each. A new
  `Project` claim, a queue delta, and an aggregate trigger now each land in the
  owner that holds the state they change; the Daemon maps a `WorkerEvent` onto
  the owner and broadcasts what the owner decided. The `WorkerHost` values it
  holds are still its own — the routing component owns the table, not the
  lifetimes.
- **The Manager kept the Document.** `activity.ts` owns the interpretation of
  pi's stream (the phase word, the tool that names it, the two in-flight maps and
  their clock) because those are readings, not Document state. It hands the
  operations an event implies to the Manager, which applies them before the phase
  is published, so a listener never sees a word the Document does not agree
  with. The projection, the refresh boundary, the mutation line, and the
  fan-out stayed together: they share the Document. Later slices moved the
  Document, the refresh boundary, and the fan-out to
  `host/session-runtime/publication.ts` and kept execution with the Manager
  ([ADR 26](0026-logical-components-and-physical-deployment.md)).
- **Residual limitations, unchanged by this slice.** The repository's root
  `tsc --noEmit` still compiles the bridge as one program, so the checked
  component table remains authoritative there (commit 3's note); the
  daemon-global credential services, the duplicated listing-summary derivation,
  and the web feature decomposition remain out of scope; and `manager.ts` is
  still the largest host file, now holding one owner instead of two.

## Consequences

- Internal project references add build configuration and a second place to
  notice when a layer gains a file. In exchange, an illegal import fails in the
  editor and in `tsc`, and the boundary gate shrinks to the rules a compiler
  cannot state.
- Schemas add a runtime cost at crossings the bridge already pays for by hand;
  they remove the possibility that a decoder and a type disagree. The bridge
  keeps owning its wire so pi's types can change without invalidating cache
  records or the browser build.
- Splitting `manager.ts` and `daemon.ts` last means the largest files stay large
  for most of the wave. That is the point: their size is a symptom of shared
  implicit state, and the earlier commits are what make the split mechanical
  rather than textual.

Out of scope for this record: the daemon-global credential services, the
duplicated listing-summary and git-runner derivations, and the web feature
decomposition. Each is a separate change against the boundaries this record
establishes.
