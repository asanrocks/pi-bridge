# ADR 26: Logical Components and Physical Deployment

**Status:** Accepted. Stages 1 and 2 are landed and verified: the shared model
door and the environment-entry enforcement are current behavior, and
`architecture.md §3` describes both as such. The browser-to-host resolution
error is current behavior too — `web/tsconfig.json` references the model alone,
so a browser file that names the host is `TS6307` — which leaves the package
split as the only open part of stage 3: workspace package/export isolation is
not current behavior, so read "the model package" below as the target shape.
The record becomes Implemented when that split lands; what the gates still hold
until then is recorded under "What remains gate-enforced".

## Context

The component table in architecture.md §3 answers two questions with one
column. Some rows are components because they own an invariant — the Document,
the Session runtime, the queue publication. Other rows are there because they
run somewhere: Browser Session, Browser state, Browser transport. The second
kind exists only because a browser is a different runtime from the daemon, and
the table has no way to say so.

That conflation has three visible costs.

1. **The environment boundary is enforced by a gate, not by resolution.** The
   web project resolves any bridge source file as an out-of-project input, so
   `web/src` importing a host module — `src/host/daemon.ts` included — compiles
   clean ([ADR 25](0025-component-doors-and-the-compiler.md), evidence 2, which
   proves the mechanism on a core file and states the reason it covers every
   one). What stops it is the layer rule in
   `scripts/check-bridge-boundaries.mjs`, which means the rule is a scan of the
   tree rather than a property of the code.
2. **One entry has three representations, and the cache one is unconnected at
   run time.** The canonical `Entry` is the model. `WireEntry`
   (`src/core/protocol/wire-values.ts`, `EntrySchema`) is the stripped wire
   projection the socket validates, held to its declared interface by
   `src/core/protocol/wire-conformance.ts`. `CacheEntry`
   (`src/core/replication/contract.ts`) is a third, separately stripped
   projection — persisted lifecycle, lazy fields null, keyed by
   `(sessionId, ord)` — and it is neither the wire entry nor the canonical one.
   Its type derives from the model (`Omit` over `PersistedEntry`), and — before
   this record was implemented — its runtime validator (`isCacheEntry`) was
   written by hand field by field, because the Replication component may name
   the Protocol contract and nothing else. A field added to the model therefore
   landed in three places, and the third had no schema and no conformance
   assertion the compiler could check. Slices 2 and 7 of the build close it:
   the record decoder is now composed from the entry schema
   (`src/core/protocol/cache-record.ts`), with the projection asserted against
   `CacheEntry` in `wire-conformance.ts`.
3. **A placement is encoded as a dependency edge.** `tsconfig.host.json`
   references the viewmodel project, and no host module names a viewmodel
   module: the edge exists because "browser-safe" was ordered below "Node", not
   because the host computes a ViewModel. The layer graph therefore says the
   host depends on rendering, which is the opposite of the intended rule.

None of this is a review failure. It follows from one rule: the package is the
deployment, so every other boundary inside it is a lint rule, and a lint rule
cannot hand a consumer a type.

## Decision

**The package boundary follows the environment. The door follows ownership.**

A package exists where two bodies of code must not link against each other's
runtime. A component exists where one body of code owns an invariant that no
other body may write. The two are decided by different questions, and each gets
the enforcement mechanism that can actually express it.

### The two axes

| Axis | Question | Decides | Enforced by |
| --- | --- | --- | --- |
| Logical component | Who owns this invariant? | The values, the pure transitions, the effect seams it requires, its door | `index.ts`/`contract.ts` doors, the manifest, and the door lint ([ADR 25](0025-component-doors-and-the-compiler.md)) |
| Physical deployment | Where does an instance of it run? | Its adapter, its lifetime, the effects it may perform | Package resolution and project references: an import the environment cannot honour fails `tsc` |

### One package per environment, not per component

The repository already distinguishes exactly three environments, in the
compiler options of its five layer projects:

- **pure** — `lib: ["ES2024"], types: []` (`tsconfig.core.json`,
  `tsconfig.viewmodel.json`). No `node:`, no DOM.
- **Node** — `types: ["node"]` (`tsconfig.host.json`, `tsconfig.shell.json`).
- **browser** — DOM libs and `vite/client` (`web/tsconfig.json`).

Those three are the intended packages, and every arrow points at the package a
module imports — the model is the dependency, and neither placement depends on
the other:

```text
pi-bridge      (Node)     ──depends on──▶ pi-bridge-model (pure)
pi-bridge-web  (browser)  ──depends on──▶ pi-bridge-model (pure)
```

The model imports neither placement: it has no environment to reach into. What
each holds:

| Package | Environment | Holds |
| --- | --- | --- |
| `@earendil-works/pi-bridge-model` | pure | Document, entry projection, replication, wire values and their decoders, the cache projection, ViewModel |
| `@earendil-works/pi-bridge` | Node | Session runtime, Worker and its deployment modes, transport, Daemon, storage, listings, repository reads, agent control, git stamps, CLI |
| `@earendil-works/pi-bridge-web` | browser | store, browser Session selection, network, features, rendering |

The pure package keeps the contents of today's browser-safe surface. The model
package owns the browser-safe `.` entry, while the Node package owns the
Node-only `./node` and `./cli` entries. The curated browser-smoke entry keeps
resolving the same browser-safe symbols. What changes is that the pure half is
now a package the browser *depends on* rather than a directory the browser
reaches into, so an environment cannot be named by accident.

Membership has one test: **a module belongs to the pure package when a second
placement must agree with it.** Purity is a precondition, not a reason — a host
module that happens to be pure stays with the host, because no browser has to
agree with it. The ViewModel stays, although the host never computes one, for
the opposite reason: it is pure, and a second client that wants the same
projection must not have to depend on the browser package to get it.

A package per logical component is explicitly not the target: a door inside a
package is a lint rule however many packages surround it, so fifteen packages
would pay versioning and resolution cost for the same enforcement the manifest
already gives — the finding ADR 25 recorded, which this record keeps at
component granularity.

### What is shared, and what is not

An instance of a component is never shared across a placement; its module is.

Shared by `pi-bridge-model`, because both placements need the same answer:

- the Document, Entry, and Patch model with the JSON-Pointer path grammar;
- `applyEvent`, refresh, seal, and the entry projection;
- the client replica, initial-sync planning, cursor validation, and cache
  projection policy;
- the wire values and the browser socket's frame decoder — the frame format
  that crosses an environment boundary; the Daemon↔Worker frames are Node to
  Node and stay with the Node package;
- the cache projection (`CacheEntry`, `CacheEntryRecord`) and its record
  decoder, which are a projection of the model and not a second wire entry;
- the *description* of each command: its name, argument tuple, and result type;
- the ViewModel, which the host does not consume but must not withhold from a
  second client.

Not shared, because they are the placement:

- the Manager, the Activation, and the Session runtime's admission — a browser
  holds an attachment, not a runtime;
- sockets, child processes, filesystem, git, and pi runtimes — the Node
  adapters;
- IndexedDB, the DOM, and React — the browser adapters;
- the lifetimes themselves: an Activation's collection and a browser
  attachment's rollback are different state machines that agree on the model.

### Effects enter through seams

A shared module may not perform an effect. It declares the seam it needs,
beside the values it owns, and the placement supplies the implementation —
`capability` is the Activation handle ([glossary](../glossary.md) B.8) and is not
reused for this.

This is already the house pattern — `GitStampExtensionBundle`,
`AgentToolProvider`, `SessionObserver`, and the replication store seam are all
of it — and it becomes the rule rather than a habit:

```ts
/** A shared module names the effect it needs; a placement implements it. */
interface SessionFileStore {
	read(projectId: string, stem: string): Promise<Uint8Array | null>;
	write(projectId: string, stem: string, bytes: Uint8Array): Promise<void>;
}
```

A seam carries authority, not only data. The browser is handed the replica and
the pull path; it is not handed a mutation surface it cannot legally call, and a
browser seam whose verb would reach a host runtime is not expressible instead of
being refused at runtime.

### Derivation, not transcription

A declaration that adds no policy is derived from the one that does. The
command set is declared once; a placement's method type, a handler table, and a
reply type are mapped types over that declaration, so a command with no
implementation is a compile error at the boundary that owes it:

```ts
export type SessionCommands = {
	[K in keyof SessionCommandSpec]: (
		target: SessionTarget,
		...args: SessionCommandSpec[K]["args"]
	) => Promise<SessionCommandSpec[K]["result"]>;
};
```

The same rule answers a door that is in the wrong place: **a door that forces a
second expression of a value is a misplaced door.** Move the value to the shared
side instead of restating it behind the door.

### Runtime validation belongs to ingress

Types govern code that shares a program. They say nothing about bytes. Four
places receive bytes, and each has exactly one decoder that produces a typed
value:

| Ingress | Decoder | Produces |
| --- | --- | --- |
| Browser socket frame | the Protocol frame decoder (`EntrySchema`) | a typed push or reply |
| Daemon ↔ Worker frame | the Worker wire decoder | a typed request, reply, or event |
| Session file and Project listings | the storage reader | a validated `SessionRef` and entry list |
| IndexedDB cache record | the cache record decoder (`isCacheEntry`, `decodeCacheRecord`, composed from the entry schema) | a validated `CacheEntryRecord` — the cache projection, not the wire entry |

Every seam past a decoder takes the typed value and re-checks nothing; a
`typeof` guard inside the program names the boundary it serves or it does not
belong.

What a decoder validates is the projection it produces, which is why the three
representations need a stated relation rather than three independent
validators. Two forms are admissible, and the choice is per projection:

- **One canonical schema, views over it.** The model's shape is declared once as
  a schema; the wire schema and the cache schema are views over it, each
  expressing only its own escape (a wire entry carries both lifecycle forms and
  nulls its lazy fields; a cache record is sealed-only, keyed by
  `(sessionId, ord)`), so a model field adds itself to both.
  `wire-conformance.ts` is the existing half of this: it holds the declared wire
  interface and its schema together at compile time.
- **An explicit, total conversion.** Otherwise the projection states one
  function `model → projection` and one `projection → model` where the reverse
  is needed, and its output type is derived from the schema rather than written
  alongside it. The conversion is the only place the projection's shape is
  stated.

Either way the rule is the same: a projection is not a second model. A cache
record is not a wire entry, and it is not validated by the wire schema; it is
validated at its own ingress, by a decoder that the model's schema or the model's
conversion produces. Writing that decoder field by field is the third form, and
it is the one this record rejects — it is a hand-maintained copy of the model's
shape with nothing tying it to it.

## Consequences

These are consequences of the full decision. Where a stage has already delivered
one, the bullet says so; the rest describe the after state of stage 3, not
current behavior.

- The browser package cannot name a host module at all: it does not depend on the
  Node package, so the import fails to resolve (`TS2307`), and declaring the
  dependency would fail a browser-targeted build on the `node:` imports inside
  it. The layer scan loses the rule it cannot enforce.
- The wire values, the projection, and the replica compile once and are
  consumed by both placements, so a protocol change breaks both sides at build
  time rather than at run time. The cache projection gains the same treatment:
  its decoder is derived from the model instead of maintained beside it.
  (Landed: stage 1 and the cache-decoder slice.)
- The manifest keeps its job — doors, entries, and each component's outside
  world — and loses the cross-environment rows, because a package entry is
  enough to state them.
- `AGENTS.md`'s "keep bridge as one package" constraint becomes one package per
  environment. That is a deliberate reversal of a documented rule, taken because
  the rule is what makes the environment boundary a scan.
- The `pi-*` declaration aliasing in `tsconfig.layer.json` stays as it is; the
  packages consume built declarations exactly as the layer projects already do.
- Cost: three workspaces instead of one, and one more resolution step in the
  web build. Only a package an outside consumer installs has to be published;
  the browser package can stay a workspace-private build target, which removes
  most of the cost.

### What remains gate-enforced

`web/tsconfig.json` is now composite and references `tsconfig.model.json`
alone, so "the browser may not name the host" is `TS6307` — a resolution error,
not only the manifest row that still states it. The three obstacles this record
listed are cleared, each by a decision rather than a workaround:

- `web/src/infra/state/store.tsx` and `store.ts` are one module name with two
extensions, and `include` keeps one file per extensionless name, so the React
half was in the program only because an import pulled it in. The pair is named
in the project's `files`, which is what a composite project requires and what
keeps the DOM-free half (imported by the suite under Node) and the JSX half in
one concept.
- The `paths` entries for `@earendil-works/pi-asr/dictation` and `.../dom` read
that package's sources, which a composite project refuses (`TS6307`). They are
gone: the browser program resolves it through its `exports` to
`packages/asr/dist/*.d.ts`, exactly as the layer projects resolve the other
`pi-*` packages, and the web build keeps its own vite alias to the sources so
HMR on ASR still works.
- `rewriteRelativeImportExtensions` is switched off in the browser project. It
never emits, so a rewritten `.ts` specifier has no output to point at and
reported `TS2878` on every import of the shared model.

The one consequence to name: a reference is consumed through declarations, so
`check:bridge-web` builds the shared model (`tsc -b tsconfig.model.json`) before
it type-checks the browser. The package split replaces that build with an
ordinary package dependency, which is why it stays stage 3.

What the gates still hold is what the compiler cannot: the aggregate rule (the
browser may name `core` contracts and the root modules it declares, but not
`core/index.ts` or `viewmodel/index.ts`, which the model door replaces), the
component doors, the manifest's tables, and the entries' `node:` rule. Each of
those is a statement about *which door*, not about *which environment*.

### Duplication retained, and why

Applying the derivation rule deleted the declarations that only restated a
decided value: the Worker's second `session_settled` outcome, its private
`projectId`/`stem` address, an actor alias that shadowed a protocol name, an
unnamed service alias, nine `Declared*` frame aliases no reader named, and nine
command forwarders whose verb set is the specification's. What survives is what
a second expression cannot reach:

- **`SessionTarget` has three meanings** — the browser's open request target
  (`sessionId` optional), a Worker's admission target (`cwd`, registration,
  activation), and the browser Session component's displayed address (which is
  `SessionAddress` under a name that predates the split). Renaming them is an API
  change across three placements, not the removal of a duplicate, so it is
  carried rather than renamed here.
- **`PulledValue` and `FieldValue`** are separate wire shapes: the browser's pull
  reply carries the value alone, while a Worker observation also reports whether
  the entry is still live. `WorkerPulledValue` stays as the Worker contract's
  name for the latter at its own door — a boundary vocabulary, not a second
  shape.
- **The worker's positional client and dispatch arms** name fields because a flat
  socket payload cannot be derived from a type at runtime; the frame union and
  the schema conformance check catch a drift. The binder that re-supplies a
  target into the command surface is the same case for the same reason, so its
  members are named once and checked against the specification.
- **`workerResultSchemas`** stays a runtime table: it validates values arriving
  from a socket, which a type cannot do.

## Alternatives rejected

- **One package per logical component.** The door tax stays identical (the lint
  rule is the enforcement either way), and the count of versioned, resolvable,
  publishable surfaces grows to fifteen.
- **One package, with the environment boundary as a gate.** Current behavior;
  it cannot express "the browser may not name the host", and it is why a door
  rule can demand a second decoder.
- **One decoder per representation, kept in sync by a conformance test.** The
  cache record is a projection of the model, not a wire entry; a test asserting
  that three hand-written shapes agree records the duplication instead of
  removing it.
- **Validating a cache record with the wire schema.** The two are different
  projections — a wire entry carries both lifecycle forms, the live one with no
  `ord`, while a cache record is sealed-only and stored under a
  `(sessionId, ord)` key — so one schema cannot validate both.
- **Sharing the runtime instead of the module.** A browser and a daemon cannot
  share a Manager, an Activation's admission, or a lifetime cursor; only the
  values and pure transitions cross.

## Acceptance

The record lands in stages, and each stage is reviewed against its own criteria.
Nothing here is Implemented until every stage is; a stage that ships does not
make the rest current behavior.

### Stage 1 — shared model door (landed)

The model door (`src/model/index.ts`) re-exports the pure layers whole, compiles
in `tsconfig.model.json` with `lib` without `dom` and `types: []`, and is the
aggregate the browser names, so a web file reaching `core/index.ts` or
`viewmodel/index.ts` is refused.

### Stage 2 — environment-entry enforcement (landed)

Scoped to which environment compiles the package's published surfaces, and to
the two tables that describe that graph. Accepted because all of the following
hold:

- **Model/shell entry ownership.** The browser-safe `.` entry (`src/index.ts`)
  is listed by `tsconfig.model.json` and the Node entries (`node.ts`, `cli.ts`,
  `cli-args.ts`, `cli-banner.ts`) by `tsconfig.shell.json`, so each entry
  compiles with the `lib` and `types` of the environment it is published for.
  The ownership is the manifest's `createEnvironmentEntries` decision, and
  `check-bridge-layers.mjs` fails when an entry is listed by the wrong
  environment's project or by none.
- **Compiler references and manifest agreement.** A layer's `mayImport` in the
  manifest equals the reference set its project declares, so the layer rule the
  boundary scan applies and the graph the compiler enforces are one set of
  edges. Widening either side alone fails the layer check. The two statements
  stay separate on purpose: comparing a single table with itself would be
  vacuous, and the equality check is what notices a scan widened beyond what the
  compiler grants.
- **Browser-safe public entry check.** The manifest-declared browser-safe
  entries are held to no `node:` import, which is the half of that entry's
  purity neither the compiler nor the layer scan can reach.
- Verified by the layer and boundary fixture suites, and by a `tsc --noEmit`
  for the model, shell, host, and web projects plus the build solution.

### Stage 3 — package split (open)

Not part of the landed stages, and the acceptance above must not be read as
covering it. Still open:

- **Workspace package/export isolation.** One package per environment
  (`pi-bridge-model` pure, `pi-bridge` Node, `pi-bridge-web` browser) with
  `exports` maps, so a placement's surface is a resolution surface rather than a
  project include.
- **Browser-to-host resolution error.** The browser build resolving nothing
  from the Node package (`TS2307`). Its substance is current behavior: the
  browser project references the shared model alone, so naming the host is
  `TS6307` (see "What remains gate-enforced"). What stays open is the package
  surface — a resolution error that comes from a package the browser does not
  depend on, not from a project it does not reference.
- **The host naming the model door.** The host still reaches the pure layers
  directly; stage 3 is where that becomes the model door, and where the
  host→viewmodel reference edge (context cost 3) disappears.

The record is Implemented when stage 3 is accepted, and only then. The cache
decoder derivation and the single command declaration this record also calls
for are already current behavior, landed in earlier slices, and are not
restated here as open work.

**No gate is retired yet.** Every check that exists today still holds a rule
nothing else can express: the component doors, the aggregate rule, the public
entries and their re-exports, the styling and icon contracts, and the runtime
decoders for the four ingresses. The cross-environment row of the layer scan is
now backed by the compiler (`TS6307`), so what a later change deletes is the
scan's copy of a rule the project already fails on — not the rule itself.
