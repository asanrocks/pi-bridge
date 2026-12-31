# pi-bridge architecture

This document is the high-level current-truth description of pi-bridge. It
explains the problem, the central model, the layer boundaries, and the
invariants that let a browser or another client observe and steer a pi
Session without reimplementing pi's event loop.

## 1. Problem and central insight

A pi Session is durable JSONL plus a live event loop. A client needs a stable
conversation while the Session is streaming, reconnecting, branching, and
being viewed by more than one client. Sending raw events makes every client
rebuild the same state machine and makes late join, lazy content, and partial
turns transport concerns.

pi-bridge instead synchronizes a **Document**. The host owns one canonical
Document for one live Session. pi remains the durable backing store and the
source of events; the bridge projects events and durable entries into
immutable patches. A client holds a `DocumentMirror`, applies the same patches,
and pulls only the lazy values it needs. A reconnect gets an authoritative
initial sync rather than a replay of an event history.

This separation gives each concern one owner:

- pi owns persistence, model execution, tool execution, and event ordering.
- the host owns Project routing, live Activations, the canonical Document, and
  the WebSocket protocol.
- core owns the wire-safe types and pure Document, patch, and sync functions.
- the web client owns the URL projection, cache seed, ViewModel, and rendering.

## 2. Domain model

A **Project** is static daemon configuration: one canonical, allowlisted
working directory and its pi Session storage namespace. A **Session** is one
conversation inside a Project. Its public address is `(projectId, stem)`, where
`stem` is a normalized relative path below the Project's Session directory.
The durable `sessionId` from the pi header is the cache identity, not the URL
address.

An **Activation** is the daemon-internal live runtime for exactly one Session.
It holds one Session runtime: the Manager that executes the Session and the
publication owner (`session-runtime/publication.ts`) that keeps its canonical
Document. An Activation is never rebound to another Session and is never sent
over the wire. Several Connections may attach to the same Activation; each
Connection has at most one attached Session. A dormant Session is represented
by its file and is opened into an Activation on demand. An idle Activation is
collected when it has no Connections and is not streaming or compacting,
subject to the host's idle collection policy.

Separately from runtime retention, every Session carries a durable,
user-visible **location**: Inbox (the attention list), Later (parked by
decision), or Archive (the default — browsable history). The first two are
persisted by the Worker at `<sessionDir>/.pi-bridge/locations.json`, keyed by
the session's stem — its address, so the queue's membership is the store's key
set — while Archive is the absence of a record. Sending a message places a
Session in Inbox (and a refused preflight restores the placement it replaced);
a user move decides the rest. The Inbox and Later Sessions are the queue: it
survives idle collection and daemon restarts, and browsing a Session never
changes its location. The queue slice also carries a live spawned Session,
derived from its runtime and the place of the queued Session above it, so the
sidebar can draw the tree; the row is not a member, and nothing that counts the
queue counts it.

*Running* is a runtime attribute, not a location: it is reported when an
Activation is streaming, running a tool, or compacting, and it is never stored
— so a restart has no execution state to recover, and a settlement writes
nothing. Runtime retention — whether an Activation exists, whether it is
streaming — is execution detail that stays in the Document and never appears
in a listing row as durable state.

The daemon enforces the important ownership rules at its boundaries:

- Project ids and stems are validated before filesystem resolution.
- Existing and intermediate symlinks must remain inside the Project's Session
  namespace.
- One address has at most one live Activation, including while creation or
  collection is in flight.
- A durable `sessionId` cannot be claimed by two Project/stem addresses.

The browser navigates by URL relative to the Daemon's configured base path.
For example, with `basePath` set to `/pi`, the launcher is `/pi/` and the
Session at `/pi/demo/work/review` has Project id `demo` and stem `work/review`.

```text
/                              launcher and the global queue
/<projectId>                   Project home and floating compose draft
/<projectId>/<relative-stem>   one Session
```

The URL is the navigation source of truth. The Project home is unattached and
can admit the first prompt through `newSession`; there is no empty daemon
Session created only to hold a draft.

## 3. Layers and ownership

```text
pi runtime
  | ordered events and durable entries
  v
Session runtime: one Session's canonical Document and its execution
  | unfiltered patches and initial-sync frame
  v
Connection: one WebSocket, attachment, RPC demux
  | replace/patch pushes, registry pushes, RPC replies
  v
BridgeClient + DocumentMirror: browser-side replica and typed RPC
  | store root, ViewModel, pull queue, URL and cache orchestration
  v
React web client: Session reading, steering, and rendering
```

The layers are logically separate even though the daemon runs them in one
Node process. [Component boundaries](boundaries.md) states what each area is —
a component, a placement, or a crossing — and what may pass between them; this
section states the layer graph and what each component owns. Two mechanisms
keep them apart. Five composite TypeScript projects (`tsconfig.<layer>.json`,
one per layer) split `src/` into disjoint file lists with references only to
lower layers, so `tsc -b` and the editor report an import across layers as a
resolution error. A component manifest in
`scripts/bridge-manifest.mjs` states what the projects cannot: every component
directory, its public entries (`index.ts` and a type-only `contract.ts` where
one exists), the modules those entries may wrap, its sanctioned test doors, and
its exhaustive outside world — the exact files it may reach, not the
directories they live in. A layer rule orders `core` → `viewmodel` → `model` →
`host` and the web client, confines `node:*` to the host, and treats a layer's
root modules as surface only where that layer declares them (`core` declares
`agent-contract`, `build-identity`, `command-spec`, `git-stamp`, `reactor`, and
`recovery`; its components are reached through their doors and its remaining
root files stay private).

The `model` layer (`src/model/index.ts`) is the shared kernel both placements
must agree on ([ADR 26](adr/0026-logical-components-and-physical-deployment.md)).
It is a re-export door over `core` and `viewmodel` whole — not a second model,
so the declarations stay with the layers it wraps — and it compiles in
`tsconfig.model.json` with `lib` without `dom` and `types: []`, which makes a
DOM reference fail there while the host project would accept it; a `node:`
import fails the layer rule instead, since an import resolves through
`@types/node` whatever `types` says.

The browser is its first placement: its feature, state, network, and
persistence modules name the door, and the layer table declares `model` as the
browser's aggregate, so a web file that reaches `core/index.ts` or
`viewmodel/index.ts` directly is refused rather than quietly reaching the same
names around the door. Component internals that compose the model keep naming
the narrower door they need (the browser Session component names the Document
and Replication entries and the Protocol contract), which is the manifest's
ordinary rule. The model door and the environment-entry enforcement below are
current behavior; workspace package isolation — `exports` maps and a browser
build that cannot resolve the Node package — is the open stage of
[ADR 26](adr/0026-logical-components-and-physical-deployment.md), and the host
still names the pure layers until that lands.

A package entry belongs to the project of the environment it is published for,
and that listing is the enforcement: a project states one `lib` and one `types`,
so an entry compiled there is checked in the world it ships to. The browser-safe
`.` entry (`src/index.ts`) is therefore listed by `tsconfig.model.json`, which is
why a DOM reference in it fails to compile, and the Node entries (`node.ts`,
`cli.ts`, `cli-args.ts`, `cli-banner.ts`) are listed by `tsconfig.shell.json`.
Neither the compiler nor the layer scan refuses a `node:` *import* in the `.`
entry — it resolves through `@types/node` whatever `types` says, and the entry
sits outside every layer directory — so the boundary scan holds the
manifest-declared browser-safe entries to `allowNodeBuiltins: false` instead.

This is the enforcement ADR 26 stage 2 accepts: entry ownership by project,
manifest `mayImport` equal to the project references, the browser project's
single reference to the shared model, and the browser-safe entry's builtin
check. The reference is what makes "the browser may not name the host" a
resolution error (`TS6307`) rather than a scan rule: `web/tsconfig.json` lists
`web/src` and references `tsconfig.model.json` alone, and `check:bridge-web`
compiles that project, so the edge is checked in `npm run check` without
building the layers. It is still not the package split: resolution by package
name — `exports` maps, and a browser build that cannot resolve the Node package
— and the host no longer naming the pure layers directly are what stage 3 adds.

The projects are only a boundary while they stay disjoint and ordered: a file
listed twice is importable from either side, and a reference upward makes the
illegal direction compile. `scripts/check-bridge-layers.mjs` reads the partition
with `tsc --showConfig` and fails on an overlap, an unlisted source file, a
reference that is not a lower layer, a project that is not composite, a `pi-*`
path that resolves to sources instead of declarations, a package entry listed by
the wrong environment's project, or a manifest `mayImport` that disagrees with
the project references. That last rule is what keeps one table authoritative:
the layer rule the scan applies and the graph the compiler enforces are the same
set of edges, so neither can be widened alone. It needs no build,
so `npm run check` runs it; the root `tsc --noEmit` still compiles `src/` as one
program, and the projects themselves resolve `pi-*` through built declarations,
so the build-free check verifies the partition's shape and
`check-bridge-layers.test.mjs` proves on a fixture pair that this shape yields
the resolution error.

Component doors and public entries are not the projects' to carry: a sibling
component's private file is in the same project, and a reference exposes every
file of the referenced project ([ADR 25](adr/0025-component-doors-and-the-compiler.md)
has the probes; its second one describes the browser project as it was before it
became composite). What a project's file list does decide is placement, which is
why the browser's environment edge is the compiler's while its component edges
stay with the door lint and the aggregate rule. The projects enforce the layer
direction at build time and in the editor, and the browser's environment edge in
`npm run check` as well; the scan mirrors the direction at check time for `src/`,
which `npm run check` compiles as part of the root program rather than as layer
projects. `scripts/check-bridge-doors.mjs` enforces the doors inside a layer. It
builds a Biome `noRestrictedImports` rule from the same manifest — one
`**/<component>/*` glob per directory with the declared entries negated — and
runs it over the bridge's production sources in `npm run check`, so a private
file fails the lint pass with a location. The rule matches the specifier as
written, which is why each component keeps reaching its own files as
`./name.ts`; it reads every specifier form, so a re-export, a side-effect
import, and a dynamic `import()` are refused like a static import. Test files
stay with the table because their sanctioned doors are not expressible as a
glob: `check-bridge-boundaries.mjs` holds that half and no longer repeats the
production scan, so one rule has one owner. It also checks the manifest's
structure: the declared dependencies, the layer order, and each door's declared
re-exports. A door that must be a resolution error needs a package per
component, which the one-package rule excludes.

### Component surfaces

Every component is one directory in one layer, with one runtime entry and, where
it has a seam, one type-only contract. Nothing else in the directory is
importable from outside it: `index.ts` is the runtime door, `contract.ts` the
type-only door that lets a consumer name a seam without pulling in the
implementation behind it. A component with no contract exposes its types from
the runtime entry. The last column is the outside world the component may name:
another component's door, a package-local shared leaf, or an `@earendil-works`
package. `core` there means the layer's aggregate entry (`core/index.ts`), the
one module a layer publishes for its neighbours as a whole; a browser
component instead names the model door (`src/model/index.ts`), which the layer
table declares as the web layer's aggregate.

| Component | Layer | Runtime entry | Type-only contract | May depend on |
| --- | --- | --- | --- | --- |
| Document (`core/document/`) | core | `index.ts` | `contract.ts` | — |
| Entry projection (`core/projection/`) | core | `index.ts` | `contract.ts` | Document; `pi-coding-agent` |
| Replication (`core/replication/`) | core | `index.ts` | `contract.ts` | Document; Entry projection; Protocol (`contract.ts` only) |
| Protocol (`core/protocol/`) | core | `index.ts` | `contract.ts` | Document (`contract.ts`); Replication; `build-identity.ts`; `typebox` |
| ViewModel (`viewmodel/`) | viewmodel | `index.ts` | `contract.ts` | Document; `agent-contract.ts`, `git-stamp.ts`, `recovery.ts`; Protocol (`contract.ts`) |
| Session runtime (`host/session-runtime/`) | host | `index.ts` | `contract.ts` | core; Agent control (`contract.ts`); Git stamps; `lifecycle-scope.ts`, `preview.ts`, `process-title.ts`; pi packages |
| Git stamps (`host/git-stamps/`) | host | `index.ts` | `contract.ts` | `core/git-stamp.ts`; `lifecycle-scope.ts`; `pi-coding-agent` |
| Agent control (`host/agent-control/`) | host | `index.ts` | `contract.ts` | core; `typebox`; `pi-coding-agent` |
| Session listings (`host/listings/`) | host | `index.ts` | `contract.ts` | core; Session runtime; Session storage; Worker (`contract.ts`); `preview.ts` |
| Repository reads (`host/repository/`) | host | `index.ts` | `contract.ts` | core |
| Session storage (`host/storage/`) | host | `index.ts` | `contract.ts` | `path-containment.ts`; `pi-coding-agent` |
| Transport (`host/transport/`) | host | `index.ts` | `contract.ts` | core; Worker (`contract.ts`); `lifecycle-scope.ts`, `logger.ts`, `session-commands.ts`; `ws` |
| Worker (`host/worker/`) | host | `index.ts` | `contract.ts` | core, `version.ts`; Session runtime, Agent control, Session listings, Repository reads, Session storage; `lifecycle-scope.ts`, `model-visibility.ts`, `process-title.ts`, `session-commands.ts`, `settings.ts`; `typebox`, `ws` |
| Queue publication (`host/queue-publication/`) | host | `index.ts` | `contract.ts` | core |
| Daemon info (`host/daemon-info/`) | host | `index.ts` | `contract.ts` | core |
| Worker routing (`host/worker-routing/`) | host | `index.ts` | `contract.ts` | core; Worker |
| Browser Session (`web/src/infra/session/`) | web | `index.ts` | `contract.ts` | Document; Replication; Protocol (`contract.ts`); `core/command-spec.ts`, `reactor.ts` |
| Browser state (`web/src/infra/state/`) | web | `index.ts`, `react.ts` | — | Model door; `core/build-identity.ts`, Document and Protocol contracts, Protocol entry; `infra/lib/`; `react`, `zustand` |
| Browser transport (`web/src/infra/net/`) | web | `index.ts` | — | Model door; `infra/lib/`, `infra/persist/`, `infra/session/`, `infra/state/`; `react` |
| Browser persistence (`web/src/infra/persist/`) | web | `index.ts` | — | Model door; `infra/lib/` |

`scripts/bridge-manifest.mjs` holds the exhaustive form of this table: the exact
file allowances rather than the component names above, the sanctioned test
doors, and the modules each wrapping entry may re-export.
`scripts/check-bridge-boundaries.mjs` checks the structure, and
`scripts/check-bridge-doors.mjs` derives the production door rule from the same
entries. A layer's root modules are surface only where the layer declares them.

**Core and ViewModel.** `core` is pure and browser-safe. Its Document component
(`src/core/document/`) owns the canonical Document, Entry, and Patch model and
the JSON-Pointer path grammar, exposing values through `index.ts` and types
through a type-only `contract.ts`; it names no wire envelope, cache adapter,
transport, or pi runtime type. The projection component turns pi's entry list
and live events into that model; its `index.ts` wraps the transitions and the
lifecycle types a caller observes, and the boundary gate keeps the persisted
conversion and live-event reconciliation internal. The Replication component
(`src/core/replication/`) owns the client replica (`DocumentMirror`),
initial-sync planning and cursor validation, lazy demand, and cache projection
policy with its injected store seam; it composes the public Document and
projection models and the wire envelopes, and names no socket, UI module,
storage implementation, or concrete client. The Protocol component
(`src/core/protocol/`) owns the wire contract: the request, reply, and push
envelopes, the reply decoders, transport compaction, and the browser's typed
RPC client. Its `contract.ts` is the type-only door, so a consumer that only
names envelopes — Replication included — does not reach the client or the
replica it carries. The ViewModel is also pure and maps
the active Document branch into turns, actions, git observations, sibling
navigation, and pull requests. Neither layer knows about WebSockets, the DOM,
or the filesystem.

**Host.** One Session runtime component
(`src/host/session-runtime/`) owns everything that executes for a Session: the
pi runtime, the canonical Document, command admission, observations, lifecycle
notifications, and disposal. Its public entry exposes a builder and
a runtime handle; the Manager itself is private. Inside the component the
canonical Document, the projection boundary, and the observer fan-out belong to
`publication.ts`, while the Manager keeps execution: pi construction, the verbs,
recovery, git-stamp triggering, and disposal. The Manager subscribes to pi,
applies live events, and installs persisted entries from pi's entry list
through one refresh boundary; it sends patches to its listeners. A second
component, the listings (`src/host/listings/`), owns what a Session is in a
listing: the durable placement store, a Project's history rows, and the
Worker's materialized queue with its versioned publications. Callers report
what happened (a runtime joined or left, an execution settled, a rename
completed, a placement) and the component decides the rebuild and the
consequences; the queue store and the catalog are private to it. The
transport component (`src/host/transport/`) owns the browser-facing wire: a
Connection owns one WebSocket, one attachment, and the RPC demux; it sends
initial sync before later live patches and stamps every observation frame with
the attachment generation. The same contract's server half — decoding and
refusing one client frame — is the transport's socket decoder (`decode.ts`), so
a handler runs on an admitted payload and re-checks nothing. The transport's
own contract (`contract.ts`) names the two seams it is built
against (`DaemonVerbs`, `VerbContext`), and each of those names the daemon
capabilities separately — attachment transitions, address-addressed state,
attachment-free queries, repository reads, the daemon aggregate, and the two
daemon-global services — so a handler reaches only the ones its verb implies,
while the handler tables stay private and the daemon implements a value
surface. Lazy demand and the filtering
it implies belong to the observation (the Worker), so a Connection holds no
subscription set: `pull` reads through its observation, which also decides
which later patches that stream receives. A third component, the repository
reads (`src/host/repository/`), owns the bounded filesystem and git surface
behind the attachment-free verbs: snapshot content and listings at one
repository state, the review diff directive, `git show`, the comparison base,
and Project-cwd completion. It validates the wire path and state once, parses
the state into the three trees a read can address, and bounds every spawn; it
owns no Session, listing, Connection, or Project configuration. A fourth
component, the Session storage (`src/host/storage/`), owns Project
configuration and the Session filesystem: `--allow` parsing and the Project
id rules, the stem grammar, containment after symlink resolution, exclusive
address reservation, the trash move with its subtree, and the per-directory
exclusion lock. Its public entry is the declared operations, and its
`contract.ts` is the validated `ProjectConfig` a caller addresses — never a
bare directory — so the canonical path resolution and the reserved namespaces
stay private. The git-stamps component (`src/host/git-stamps/`) owns the
repository-identity observation seam for a Session runtime: the hidden
extension factory, the serialized observation queue, the bounded `git`
runner, stamp creation, and the terminal drain the Manager awaits before
disposing its runtime. The runtime receives only the component's
factory/trigger/lifetime contract, never a git process or a stamp writer. The
agent control component (`src/host/agent-control/`) owns the
collaboration tool surface over Sessions: the live agent tree with its turn
capacity, wait, and residency policies, the canonical task-path grammar, the
inter-agent envelope, and the role briefs. Creation, delivery, probing, and the
path/stem mapping are the Worker's, injected as `AgentControlDeps`; a Session
runtime is given only the component's type-only `AgentToolProvider`, so the
tree stays behind the tools. The Daemon
owns Connection registration, the browser attachment stream, delivery, HTTP
serving, and two daemon-global credential services (dictation, text polish). Its
three stateful halves are separate owners rather than fields of the socket
object: the routing table (`src/host/worker-routing/`) holds the accepted
registrations and the Project → registration join; the queue publication
(`src/host/queue-publication/`) holds each registration's slice and version, the
published baseline, its revision, and the one publication timer; and the daemon
info publication (`src/host/daemon-info/`) holds the aggregate's revision, the
serialized read, and its coalescing push. Each exposes one contract, so the
Daemon keeps the sockets and the fan-out and owns none of that state. Everything that
executes — Projects, Session storage, the Activation registry, Manager
creation, pi runtimes, the model catalogue, settings, and the repository read
surface — belongs to the Worker component (`src/host/worker/`) behind one seam
(`src/host/worker/contract.ts`), with an authorization identity (incarnation +
generation) per registration. The contract is values and opaque ids only —
registration, Session target, observation, and frame identities — so the Worker
runs in-process, behind a Unix socket, or as a spawned child without the
Daemon branching on locality, and a command names the Activation it was
composed for.

`src/host/worker/worker-host.ts` is the deployment seam that produces a
Worker, and `src/host/worker/worker-protocol.ts` is the only encoding of the
contract. The
`hello` push is the registration handshake and the Daemon's only source of
Project configuration: acceptance is all-or-nothing, so a duplicate id or a
collision with a reserved asset root closes the link instead of routing a
partially claimed set. Project names are claimed by the Daemon from what a
Worker advertises; a Worker never needs to know the serving surface's
namespace. A Daemon may register several Workers; the join of the
accepted registrations is its routing table (`src/host/worker-routing/`), a
Project id is served by exactly one of them, and a conflicting registration
fails startup rather than splitting
an address between two execution owners. A lost link withdraws only that
registration's Projects; it does not kill the Worker's runtimes or disturb the
others. Because a registration cannot outlive execution, exclusion is a
Session-directory claim (`src/host/storage/storage-lock.ts`) held by the Worker itself,
reclaimed only under a single-winner guard, and a Worker that cannot claim its
directory refuses to serve rather than writing JSONL unsynchronized.

**Web.** `BridgeClient` is the only browser-side wire envelope owner. Its
DocumentMirror applies `replace` and `patch` pushes with immutable structural
sharing. The web store holds the current Document root, the current
Project/stem address, Project metadata, the queue, draft and
UI state. The browser Session component (`web/src/infra/session/`) owns
Session selection — the requested target, the displayed view, and the
committed attachment — behind one contract; the route-driven connection layer
seeds an optional cache mirror, opens the URL address, promotes the target
after an address-bearing initial sync, and reissues visible lazy pulls.

## 4. Data model

The canonical value is:

```text
Document {
  status: Status
  entries: Record<id, Entry>
}
```

`status` contains the selected leaf, Session name, model identity, thinking
level, streaming and compaction flags, token/cost statistics, context usage,
and pending steer messages. `entries` contains the complete wire-safe union:
messages, tool results, user bash executions, compaction and branch summaries,
model and thinking-level changes, labels, Session info, and custom entries.
Sealed entries are immutable. During a turn, the live form of the item in
flight sits beside them under the id pi reserved for it, marked
`isSealed: false`.

Two inputs meet in the document:

- `applyEvent(document, event)` is the live half: it opens the in-flight form,
  updates status, appends streamed strings, and applies streamed end values.
  It never writes an entry that already sealed.
- The entry projection (`createEntryProjection`) is the authoritative half,
  and the only entry lifecycle: `refresh` installs each appended suffix entry
  under its own id — content, parent, timestamp, `isSealed: true`, and `ord` —
  including entries no event announced, and `settle` removes live forms that
  never persisted at a settle boundary.

Sealing is a replacement under an unchanged id, never a rename. Cancellation
finalizes assistant and tool-result entries as aborted or error entries; it
does not remove a persisted partial entry.

`ord` is the zero-based position in the complete persisted Session entry list.
It is sync and cache metadata, not render order, and it is assigned together
with `isSealed: true`; a live form has neither.

Laziness is a wire projection, not a canonical storage property. The canonical
Document holds real values. Thinking text, tool-call arguments, tool-result
content, and tool-result details are null only in a wire or cache projection
when they have not been pulled. Text, metadata, summaries, and Session state
are wire-eager. Git stamps are ordinary custom entries: they persist, seal,
cache, and synchronize through the same Document while remaining inert in pi
context.

## 5. Sync model

### Push and RPC channels

One WebSocket carries two typed channels. Frames with an `id` are RPC calls or
replies. Frames without an `id` are server pushes. RPC replies carry
acknowledgement, query data, or an error; Document state arrives only through
pushes.

An attachment transition crosses both channels with one identity: the reply
names the `generation` its initial-sync frame carries, and the frame is emitted
before the reply (`core/protocol.md §Attachment generations`). A client never
infers from arrival order which attachment it holds — it compares generations.

The push contract is:

- `replace` carries a `SessionRef`, a complete wire-projected Document, and
  the attachment `generation` (architecture.md §7) that produced it.
- `patch` carries ordered Patch operations and the attachment `generation`.
  Only a cursor-aware initial-sync patch carries a `SessionRef`; live patches
  do not. An address-bearing frame establishes the client mirror's
  generation, and a live frame from an older attachment is dropped before
  the mirror — same address or not.
- `queue_changed` carries the queue: a `snapshot` first (every Inbox and Later
  Session, plus the live spawned Sessions drawn under them, ordered Inbox →
  Later, each group by placement stamp descending), then `delta` frames of
  complete changed rows, removed addresses, and the Projects whose cached
  history a publication invalidated. Membership is the stored location, never
  runtime retention — an archived Session is never a member, and a drawn agent
  row is the one exception to "never appears": a live spawned descendant of a
  queued row, which the sidebar draws in its tree. Idle collection never removes
  a member.
- `session_settled` names one execution ending, with how it ended
  (`completed`, `aborted`, or `error`) — the execution, never a pi turn
  boundary, and reported even when the reader caused the stop. It is an
  occurrence, delivered immediately, because the queue itself is published at
  most once every five seconds for execution state — a user's own placement
  publishes at a short floor instead (host/runtime.md §Queue publication). What
  to announce is the client's policy.

The host sends exactly one initial-sync frame when a Connection attaches. The
frame is sent before later live patches and before the successful navigation
reply. `openSession` resolves a Project/stem address; `newSession` admits the
first prompt before attaching. `detach` releases the Connection without
creating a new address.

### Prefix sync and cache

The durable entry list is the ordering authority. The browser cache stores only
committed, lazy-stripped entries with `ord`, keyed by durable `sessionId` and
position. It derives a `PrefixCursor` from a contiguous prefix:

```text
PrefixCursor {
  sessionId
  lastKnownId
  entryCount
}
```

The server validates the cursor against the current Session id, length, and
anchor. A valid cursor produces one address-bearing multi-operation patch for
the missing persisted suffix, current live forms, full status, and
scoped models. An absent or invalid cursor produces one address-bearing
replace. Either form repairs the mirror's authority; a replace also repairs
the Session's cache records and removes stale suffixes.

A client may seed a candidate mirror while opening another address, but the
current mirror is promoted only when the initial-sync frame names the target
`SessionRef`. A failed open leaves the current mirror and route intact. Cache
absence, corruption, or a stale cursor changes performance only: the server
falls back to replace.

### Lazy pulls

The web ViewModel declares pending lazy paths while rendering. The browser
Session component's pull drainer deduplicates them against the mirror and its
in-flight requests, sends one batch, and ingests the values. Pulling an unsealed field also makes that path
the observation's live demand; pulling a committed field is one-shot. The
Worker filters live patches per observation demand and sanitizes lazy fields
embedded inside parent add/replace values, so filtered replay and fresh wire
initialization converge. The wire carries transport compaction on the live
path (`core/protocol/compact-codec.ts`): a run of patches that differs only in the
appended string sends that string alone, and the decoded frame is the
identical envelope — attachment generation included — so ownership on the
wire (architecture.md §7) is preserved rather than skipped.

## 6. State machines

### Document lifecycle

```text
bootstrap --initFromEntries--> idle
idle --live pi event--> streaming
streaming --turn_end / agent_settled--> sealing
sealing --refresh and seal--> idle
idle --idle Session verb--> idle
```

The event loop is serial. `applyEvent`, `refresh`, and `settle` are
synchronous pure projections; the host applies each resulting Patch before
dispatching the next one. `renameSession`, `compact`, and the model/level
carries a prompt brings refresh immediately when idle. `navigate` goes through
the same refresh boundary, so the leaf, the branch statistics, and the recovery
kind describe the selected branch.

### Connection and Activation lifecycle

```text
Connection: connecting -> connected
            connected --socket drop--> reconnecting -> unreachable
            connected --init failure--> init_failed

Attachment: detached --openSession/newSession--> attached(Project, stem)
            attached --openSession(other address)--> attached(other address)
            attached --detach--> detached
```

Connection recovery refreshes daemon metadata and the queue, reads the
current URL, optionally seeds the address from IndexedDB, and resolves the
address again. An Activation may continue a turn after its last Connection
detaches. Collection happens only after the host's attachment, streaming, and
compaction conditions are checked; collection never deletes the Session file.

## 7. Invariants

These are the load-bearing rules for changes across layers:

1. **The Session runtime owns the canonical Document.** No other path writes
   that canonical root; pi is the durable backing store. Inside the component,
   `publication.ts` holds it and the Manager (execution, verbs, recovery)
   reaches it only for Document writes and publication decisions.
2. **Sealed entries are immutable.** Only live forms change during streaming,
   and every live form either seals or is removed at a settle boundary.
3. **A Patch is the transaction boundary.** Every complete Patch leaves a
   domain-valid Document; a seal installs content and metadata in one
   transaction.
4. **Core, ViewModel, and the model door are pure and browser-safe.** They have
   no filesystem, network, DOM, or Node runtime dependency. The layer gate holds
   this for every file, not only inside a declared component: `core` imports
   nothing above it, `viewmodel` only `core`, `model` only those two, and the
   browser client names `model` as its aggregate and never the host.
5. **The pi event loop is serial.** The bridge observes event order and adds
   no competing turn lifecycle.
6. **A Manager serves exactly one Session.** An Activation is never rebound;
   Project/stem resolution and activation reservations enforce exclusivity.
   A Connection reaches a Session only through a target-bound command surface,
   and the Session runtime owns the work admitted against that registration:
   mutations serialize in admission order, turns/aborts/reads run immediately
   but tracked, and its terminal `close` is the one disposal path —
   collection and shutdown both go through it.
7. **Lazy values exist only at the wire/cache boundary.** The canonical
   Document contains real values; null in a projection means not pulled.
8. **Cancellation finalizes.** Aborted turns produce durable or pending error
   outcomes instead of silently removing entries.
9. **The bridge observes pi's turn loop.** `prompt` uses steering semantics;
   pushes report effects and RPC replies do not carry Document state.
10. **Initial sync precedes live patches.** A valid cursor selects a delta;
    otherwise the server sends replace. The address-bearing frame establishes
    the active Session and cache identity.
11. **Reconnect replaces authority, then repulls.** No operation history is
    retained across a WebSocket; visible lazy values are requested again.
12. **The browser Session component is the sole fetcher.** Rendered views
    declare lazy paths; the component batches, deduplicates, and issues the
    pull RPC. No other code calls it.
13. **Filtered delivery converges.** Lazy filtering sanitizes parent values as
    well as leaf operations, so filtered replay matches a fresh projection. The
    filter is the observation's: its demand is the only subscription set, and an
    initial sync clears it.
14. **Wire frames have one owner.** BridgeClient and Connection construct the
    envelopes from the Protocol contract (`src/core/protocol/contract.ts`),
    each validating at its own edge; the browser Session component applies the
    replica and publishes
    it; feature code uses typed methods and push data. Every
    observation frame carries the attachment generation that produced it —
    ownership on the wire is mandatory, and a frame from another attachment
    is dropped before the mirror and the view see it (architecture.md §7).
15. **The URL selects navigation.** The browser Session component
    (`web/src/infra/session/`) is the single owner of browser Session
    selection: it stages, commits on the address-bearing initial sync, and
    rolls back or falls back per transition; no other module writes the
    current address, the session id, the navigation route, or the candidate
    mirror. Its state belongs to one controller instance, and its public
    surface is the component contract. Every write of published state goes
    through the view port (`SessionViewPort`, implemented by
    `web/src/infra/net/viewPort.ts`) — the typed seam that is the
    controller's output surface — so the store, the route, and the address
    index are one adapter's mechanics (architecture.md §7). Selection is
    written, never read back: each publication carries it in full, so the
    component holds the record and the store writes what it was told, taking
    the store's selection over once when an instance is built. Session
    verbs exist only for the committed attachment: an intent in flight, a
    provisional cache paint, and a missing initial sync all have none. The
    component holds one intent at a time, identified by the reactor epoch that
    admitted it, so "is this completion still current" is one comparison. The
    socket reaches it as a narrow `SessionWire` — the replica, the attachment
    transitions, one pull, and the committed attachment's verbs — never as the
    protocol client (web/architecture.md §Session selection).
16. **The cache is disposable derived state.** Server validation and
    authoritative initial sync determine correctness, not IndexedDB contents.
17. **Async work is admitted by a named owner.** Every asynchronous
    transition belongs to a LifecycleScope, a reactor, or the Session runtime;
    a superseded or terminal owner ignores late completions instead of each
    call site re-checking "is this still current?", admits no new externally
    visible work once superseded (a stale completion is dropped, and a not-
    yet-sent command is never sent), and every owner drains
    before its terminal state resolves. The owner inventory below is the
    checkable form: a new asynchronous site names its owner in the same
    table, and an owner with no terminal operation is a defect, not a style
    choice. Which of the two primitives a new owner takes is decided by
    `architecture.md §Ownership primitives`: the reactor where the lifetime owns state
    and must ignore a superseded completion, the scope where it only orders
    operations and each caller needs its own result.

### Async owner inventory

Each asynchronous site names the owner that admits it; each owner names its
terminal operation and its supersede rule. Effects inside a reactor are
value-only (a step may read and write anything; an effect may only observe
and return a message), so unordered writes are unrepresentable rather than
guarded against.

| Owner | Admits | Supersede rule | Terminal |
| --- | --- | --- | --- |
| Reactor (`core/reactor.ts`) | Navigation transitions, alias resolution, creation transitions | Admission is gated by intent ownership: a superseded transition sends nothing and settles its caller; a completion carries the admitting message's epoch and the step compares; a creation's initial sync carries its operation id and commits only while its creation is the newest intent | `close()` — drains messages, effects, completions |
| Session runtime (`host/session-runtime/`) | Session commands, observations, and the idle-collection decision against one registration; the Manager and actor are private to the component | Commands capture the target; admission rejects once `close` began; a live capability is an attached observation and cancels idle collection | `close()` — disposes the runtime exactly once, drains tracked work, releases every observation |
| `LifecycleScope` (Connection transitions) | `openSession`/`newSession`/`detach` per socket | Arrival order; a disposed Connection refuses admission | `dispose()` — the awaited drain |
| `LifecycleScope` (settings mutations) | Worker-global `enabledModels` writes | Arrival order | Worker `dispose()` awaits `close()` |
| Worker client (`host/worker-client.ts`) | Requests, observation frames, and Worker events over one socket | A link that misses its heartbeat deadline is lost; a late reply finds no pending entry and is dropped; `unavailable` and a socket failure take the same terminal path, settling pending requests and ending observations with a `closed` frame | `dispose()` — shutdown request, heartbeat stopped, pending requests rejected, observations ended |
| Worker server (`host/worker-server.ts`) | One connection's observation table, its acquisitions, and its admitted dispatch | Admission closes synchronously at `shutdown`/withdrawal; an acquisition whose socket closed releases what it produced instead of installing it | `shutdown`/socket close — admitted work drained, observations released, event subscription removed |
| Storage lock (`host/storage/storage-lock.ts`) | Session-directory exclusion for one Worker lifetime | Reclaimed only when a same-host owner is provably dead; a foreign-host claim is never reclaimed | `release()` — holder-only delete; the Worker releases it after disposing every runtime |
| Git stamps (`host/git-stamps/`) | Serialized stamp observations per bind | Observation order | `GitStampExtensionBundle.end()` — called by `Manager.dispose()` *before* the runtime is disposed, so every drained observation appends to a live runtime |
| ActivationRegistry | Creation reservations, the address and durable-session-id indexes, and the collection choreography | Address-keyed reservations; the actor's phase is terminal per registration | `collect()`/`dispose()` — joinable: a second caller awaits the in-flight disposal / the memoized drain |
| Manager teardown | Runtime disposal, observation-scope drain | — | `dispose()` — idempotent and joinable; the observation scope drains before the runtime goes |
| Browser Session component (`web/src/infra/session/`) | Navigation transitions, replica ingestion, live publication, cache write-through, and lazy-demand pulls | Steps apply in mailbox order; buffered live operations are dropped by an initial-sync barrier and by `close`; cache writes gate on the committed session id and on the instance's lifetime | `close()` — stops publication synchronously, drops the schedule, drains admitted work |
| Connection pipeline | Push routing; listing and daemon frame application | `disposed` freezes writes; a queue revision gap replaces the socket | `cleanup()` — frozen; drops the Session component's pending publication for that socket |
| Worker service (`host/worker/contract.ts`) | Observations and target-addressed commands across the Daemon → Worker boundary | Address-keyed reservations; a command names its target's activation and is refused once it ended; an observation is released independently | `dispose()` — stop admission, drain observations and admitted work, dispose every runtime |
| Agent control (`host/agent-control/`) | Spawned-agent records, per-agent mailbox activity counters, one `wait_agent` timer per waiting tool call, and the residency high-water; the agent tree itself is read from Session stems, not stored | A settlement is pushed to the spawner's mailbox and resolves waiters; a record whose runtime was unloaded is loaded from its address when addressed; the storage layout is the tree, so a spawn's directory decides its parent and its name is claimed by creating the file exclusively | Timer cleared when the wait resolves (mailbox activity, steered input, or the deadline); settled runtimes past the high-water are unloaded with their status kept; the Worker's runtime disposal ends every agent. The path/stem mapping is the Worker's (`stemForAgentPath`, reached through `AgentControlDeps.addressOf`); the tool names and mail payload are `core/agent-contract.ts` |

### Ownership primitives

Two primitives implement invariant 17, and they are deliberately not the
same primitive. Both stop admission synchronously on close, apply admitted
work in arrival order, isolate a failure to its own caller, queue a
reentrant admission behind the running one, and drain idempotently — those
five guarantees are what `test/suite/reactor.test.ts` and
`test/suite/lifecycle-scope.test.ts` pin for both.

They differ in what a caller chooses between:

| | `core/reactor.ts` | `host/lifecycle-scope.ts` |
| --- | --- | --- |
| Owns state | Yes: `step(state, message)` returns the next state, `snapshot()` reads it | No: it orders operations and holds nothing else |
| Supersede | Yes: each applied message has an epoch, and a completion carries it back for one comparison | No: a caller that must drop a stale result re-checks it itself |
| Caller's result | `send` resolves `void` once the message is *applied*; an effect's completion returns as another message | `run` resolves the operation's own value, and its rejection reaches that caller |
| Cost per admission | A queue entry, an epoch, and effect accounting | One tail promise |

So the criterion is a property of the lifetime, not of taste. A lifetime that
owns state and must ignore a superseded completion takes the reactor. A
lifetime that only orders operations, where each caller needs its own result
or rejection, takes the scope — which is why the Connection's transitions
(`runTransition` replies `ok:false` from the operation's own rejection), the
Worker's settings mutations, the git-stamp observations, and the actor's
mutation line all use the scope. Replacing the scope with the reactor would
mean carrying a pending-promise table to reproduce `run`'s return value,
which is the scope's mechanism under a different name and a per-message
allocation on every mutation; replacing the reactor with the scope would move
the supersede comparison out of one place and back into every completion
handler, which invariant 17 exists to prevent. The worker link and the worker
server keep their own terminal flags rather than adopting either primitive:
their state is heterogeneous (a pending-request table, an observation table,
heartbeats, and a handshake) and their terminal ordering is asserted by
`test/suite/worker-wire.test.ts` and `test/suite/worker-lifecycle.test.ts`,
so converting them is a behavior change, not a consolidation.

## 8. Test design

Tests preserve the same boundaries used in production.

- Pure unit tests exercise `applyEvent`, the entry projection, patch application,
  immutable mirror updates, lazy filtering, cursor/cache
  policy, git-stamp parsing, and ViewModel/tree projection with hand-built
  inputs.
- Raw-object integration tests subscribe to Manager patch callbacks and use
  Connection/Daemon seams without requiring a real network. Initial-sync tests
  assert cursor validation, SessionRef pairing, subscription reset, and
  ordering before RPC replies.
- Fixture-resumed integration tests use the production `createManager` path
  with injected memory services and a faux provider. They drive full turns,
  parallel tools, aborts, silent entries, navigation, Project activation,
  and collection. This catches event ordering and seal interleavings that
  isolated reducers cannot.
- Web store, route, candidate-mirror, pull, and cache tests remain
  browser-independent where possible. The web TypeScript gate and the curated
  browser-smoke bundle protect the model door and the browser's use of it.
- The cross-layer lifecycle trace (`test/suite/lifecycle-trace.test.ts`)
  drives the whole stack at once: the real Daemon over faux-provider
  Managers, a real `BridgeClient` on a real WebSocket, the real connection
  pipeline (with an injected flush scheduler), and the real navigation
  actor. Its scenarios — attach/stream/seal, a switch leaving a session
  streaming headless, close-across-navigation, reconnect through the cache
  cursor, and daemon shutdown mid-turn — assert the invariants that must
  hold across every interleaving: the mirror projects the canonical
  Document, a left-behind stream never repaints the successor, a dead
  observation delivers nothing, a close reply implies the runtime was
  disposed exactly once, and a shutdown drain settles streaming sessions
  before it resolves.

The important test oracle is convergence: a mirror seeded from cache and
advanced by a valid initial-sync patch must equal the server's full initial
projection after lazy values are pulled. The same Document behavior is checked
through direct callbacks, the wire protocol, and the browser store.

## 9. Scope and limitations

The daemon starts pi runtimes; it does not attach to an already-running pi
process by tailing its JSONL. It serves localhost; remote access uses SSH
forwarding or a tunnel. Browser WebSockets can optionally be gated by the
plaintext `--auth` password handshake ([core protocol](core/protocol.md)
§Optional authentication); static assets stay public, the Worker registration
socket is not gated, and outside localhost the tunnel or HTTPS still protects
the password and session traffic.

Steering is single-writer. There is no collaborative conflict resolution.
The wire has no schema version or patch sequence number: WebSocket ordering
and authoritative initial sync govern delivery, with a cursor delta or replace
on reconnect. The browser-smoke gate checks the curated browser-safe exports;
there is no corresponding Node-only import gate.

Queue changes are broadcast across tabs through `queue_changed` (a snapshot,
then throttled deltas); archived history is invalidated per Project and
refetched by whichever tab displays it, so no page is pushed to a client that
is not looking at one. The daemon aggregate — Projects, catalogue, pinned scope —
is pushed as one absolute `daemon_info_changed` frame whenever a Worker
registration joins or withdraws, so an open tab gains and loses Projects live;
the `getDaemonInfo` baseline and the pushes share one revision, so the two
cannot disagree. A withdrawal is announced first as `worker_unavailable`
(the Projects and the link's failure), ahead of the observation closes and the
aggregate that follow it, so a tab can explain the loss rather than only show
it; the Launcher keeps the withdrawn Projects listed as unavailable until a
registration serves those ids again. When a live runtime is closed out from under attached
clients (a move to Archive or Trash), they are detached and receive a
`session_closed` push naming the address, so a view never stalls waiting for
a runtime that no longer exists; idle collection has no attached Connection
to notify.
The transcript supports variant paging on user messages only.

## 10. Documentation map

Read the documentation in this order: [glossary](glossary.md), this overview,
[component boundaries](boundaries.md), [core data model](core/data-model.md),
[host runtime](host/runtime.md), and [web architecture](web/architecture.md),
with [core protocol](core/protocol.md), [incremental sync](core/sync.md),
[web design](web/design.md), and the feature docs they link.

The tree has two tiers. Permanent docs outside `docs/adr/` state current
mechanisms and invariants and are refreshed in place. ADRs in `docs/adr/` are
change records moving through Proposed, Accepted, and Implemented states;
once merged, their current-truth content is folded into the permanent docs
and the file is deleted — git history is the decision record. A change record
is a historical citation, never the owner of current behavior.

Two rules keep that split mechanical, and `scripts/check-bridge-doc-refs.mjs`
enforces them in `npm run check`:

- Source and permanent docs cite permanent docs, never a change-record number.
  A citation is a path relative to `docs/` (`core/sync.md`,
  `host/git-stamps.md`, `web/design.md`, `architecture.md`), optionally
  qualified with the section it means
  (`core/sync.md §Cache projection policy`); a path in another package names
  that package
  (`packages/asr/docs/protocol.md`). A section qualifier must name a heading
  that exists, so a renamed section breaks the build instead of silently
  pointing at nothing.
- `ADR nn` names a file in `docs/adr/`. Citing a number with no file is an
error outside `docs/adr/`; inside it, a record's citations are history and are
left as written.
