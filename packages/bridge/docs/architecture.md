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

pi-bridge instead serves a **conversation protocol** (ADR 17). The host owns
one canonical Document for one live Session and derives from it an explicit
lifecycle: entry references with content revisions, kind-specific
descriptions, and payload bodies. pi remains the durable backing store and the
source of events; the bridge projects events and durable entries into the
canonical Document, and the publisher derives its wire view at drain time. A
client reads through `fetchSession`/`observe`, demands payload bodies
explicitly, and stores sealed records locally. A reconnect gets an
authorative snapshot rather than a replay of an event history, and a reload
paints from local records before the wire answers.

This separation gives each concern one owner:

- pi owns persistence, model execution, tool execution, and event ordering.
- the host owns Project routing, live Activations, the canonical Document, and
  the WebSocket protocol.
- core owns the wire-safe types, the pure Document functions, and the
  portable persistence contracts.
- the web client owns the URL projection, the conversation controller, local
  records, the ViewModel, and rendering.

## 2. Domain model

A **Project** is static daemon configuration: one canonical, allowlisted
working directory and its pi Session storage namespace. A **Session** is one
conversation inside a Project. Its public address is `(projectId, stem)`, where
`stem` is a normalized relative path below the Project's Session directory.
The durable `sessionId` from the pi header is the cache identity, not the URL
address.

An **Activation** is the daemon-internal live runtime for exactly one Session.
It contains one Manager and one canonical Document. An Activation is never
rebound to another Session and is never sent over the wire. Several
Connections may attach to the same Activation; each Connection has at most one
attached Session. A dormant Session is represented by its file and is opened
into an Activation on demand. An idle Activation is collected when it has no
Connections and is not streaming or compacting, subject to the host's idle
collection policy.

The daemon enforces the important ownership rules at its boundaries:

- Project ids and stems are validated before filesystem resolution.
- Existing and intermediate symlinks must remain inside the Project's Session
  namespace.
- One address has at most one live Activation, including while creation or
  collection is in flight.
- A durable `sessionId` cannot be claimed by two Project/stem addresses.

The browser navigates by URL:

```text
/                              launcher and global active Sessions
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
Manager: canonical Document + conversation publisher for one Session
  | persistence transactions, payload deliveries, patch stream (host-internal)
  v
Connection: one WebSocket, RPC demux, selection barrier
  | selection/persistence/payload pushes, registry pushes, RPC replies
  v
BridgeClient + persistence client: typed RPC and the conversation-data owner
  | conversation controller, store root, ViewModel, pull queue, records
  v
React web client: Session reading, steering, and rendering
```

The layers are logically separate even though the daemon runs them in one
Node process.

**Core and ViewModel.** `core` is pure and browser-safe. It defines the
Document and Entry types, JSON Patch plus `append`, event application, and
reconciliation, together with the persistence contracts: derivation
(fingerprints, references, descriptions, payload slots), the portable
persistence client, the record store, and the watch registry. The ViewModel is
also pure and maps the active Document branch into turns, actions, git
observations, sibling navigation, and pull requests. Neither layer knows about
WebSockets, the DOM, or the filesystem.

**Host.** The Manager subscribes to pi, applies events in order, reconciles
against durable entries at settle boundaries, and records the canonical view
into its conversation publisher, which derives transactions at drain time. A
Connection owns one WebSocket and one attachment, demultiplexes typed RPC
verbs, and emits the selection barrier when an attachment commits. The Daemon
owns Projects, Activation reservations and collection, Connection
registration, creation receipts, Project/session queries, and HTTP serving.

**Web.** `BridgeClient` is the only browser-side wire envelope owner: typed
RPC plus push demux, holding no document replica. The persistence client over
it is the conversation-data owner; the conversation controller decodes its
observations into the read-only Document the store publishes. The route-driven
connection layer restores the URL address from local records, selects it
atomically, and re-demands visible lazy bodies.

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
Sealed entries are immutable. During a turn, pending entries live beside them
under the id pi reserved for them (ADR 17 stable ids) — identity is stable
from the first public event; only the metadata and file position complete at
seal.

The event path is delta-driven:

- `applyEvent(document, event)` creates pending skeletons, updates status,
  appends streamed strings, and applies authoritative end values.
- `reconcile(document, piEntries, options)` walks the complete durable list in
  file order, discovers silent entries, repairs status, and assigns `ord`.

A seal is the authoritative `entry_appended` for an id the Document already
holds pending: one in-place transaction installs the durable record — never a
rename. Cancellation finalizes assistant and tool-result entries as aborted or
error entries; it does not remove a partial entry.

`ord` is the zero-based position in the complete durable Session entry list.
It is sync and cache metadata, not render order. It is assigned by the seal
(the `entry_appended` carries it); its absence is the pending marker.

Laziness is a delivery policy, not a canonical storage property. The canonical
Document holds real values. Thinking text, tool-call arguments, tool-result
content, and a system message's section text travel as payload slots, demanded
explicitly; a null body in a client-side decoded projection means "not
pulled". Text, metadata, summaries, and Session state are eager. Git stamps
are ordinary custom entries: they persist, seal, and synchronize through the
same lifecycle while remaining inert in pi context.

## 5. Sync model

### Push and RPC channels

One WebSocket carries two typed channels. Frames with an `id` are RPC calls or
replies. Frames without an `id` are server pushes. RPC replies carry
acknowledgement, query data, or an error; conversation state arrives only
through pushes.

The push contract is:

- `selection` carries a `SessionRef` and the committing selection operation
  id. It is the barrier a client commits an attachment on.
- `persistence` carries one coherent conversation-lifecycle transaction for a
  registered observation: index, metadata, availability, seal, abandonment, or
  source failure, at a publisher version.
- `payload` carries one live payload delivery for a registered watch.
- `sessions_changed` carries the refreshed first page for one Project.
- `active_sessions_changed` carries the global active or streaming Session
  snapshot.
- `pinned_models_changed` carries the daemon-global pinned model list.

Only `selectSession` changes an attachment, and it is atomic: the host
prepares the target activation while the current attachment stays live, then
commits — emitting the selection barrier — unless a cancel won the race.
`newSession` requires a creation operation id, admits the first prompt without
attaching, and retains a daemon-lifetime receipt; selection is a separate,
explicit step. `detach` releases the Connection without creating a new
address.

### Local records and restoration

The durable entry list is the ordering authority. The client's persisted
records are the sealed index references, final descriptions, and immutable
payloads of the persistence protocol, keyed by durable `sessionId` and content
fingerprint. Writes are compare-and-set on a never-reused index head, so two
tabs cannot corrupt each other's prefix. Restoration reads the records
network-free and paints before the wire answers; the server snapshot always
supersedes the cached metadata hint.

### Lazy demand

The web ViewModel declares pending lazy paths while rendering. One pull-loop
drainer hands them to the conversation controller, which maps each to a
payload slot: a live `watchPayload` while the entry is pending (streams until
its seal), a one-shot cache-first `fetchPayload` once sealed. There is no
polling and no retry loop — deliveries republish the decoded Document, so
anything still missing re-declares on the next render.

## 6. State machines

### Document lifecycle

```text
bootstrap --initFromEntries--> idle
idle --live pi event--> streaming
streaming --entry_appended--> sealed entry (in place)
streaming --turn_end / agent_settled--> reconcile --> idle
idle --idle Session verb--> idle
```

The event loop is serial. `applyEvent` and `reconcile` are synchronous pure
projections; the host applies each resulting Patch before dispatching the next
one. `setModel`, `setThinkingLevel`, and `renameSession` reconcile immediately
when idle. `navigate` changes `status.leafId` directly so reconciliation does
not undo a selected branch.

### Connection and Activation lifecycle

```text
Connection: connecting -> connected
            connected --socket drop--> reconnecting -> unreachable
            connected --init failure--> init_failed

Attachment: detached --selectSession(committed)--> attached(Project, stem)
            attached --selectSession(other, committed)--> attached(other address)
            attached --detach / cancelSelection(after_commit)--> detached
```

Connection recovery refreshes daemon metadata and active Sessions, reads the
current URL, restores the address's records from local storage, and re-selects
the address. An Activation may continue a turn after its last Connection
detaches. Collection happens only after the host's attachment, streaming, and
compaction conditions are checked; collection never deletes the Session file.

## 7. Invariants

These are the load-bearing rules for changes across layers:

1. **The Manager owns the canonical Document.** No other path writes that
   canonical root; pi is the durable backing store. The publisher derives the
   wire view from it — there is no second writable data owner, in the host or
   the browser.
2. **Sealed entries are immutable.** Only pending entries change during
   streaming, and every pending entry seals in place, is abandoned, or is
   finalized by pi — never renamed.
3. **A Patch is the manager's transaction boundary.** Every complete Patch
   leaves a domain-valid Document; a publisher transaction is the wire
   equivalent, one coherent unit at a version.
4. **Core and ViewModel are pure and browser-safe.** They have no filesystem,
   network, DOM, or Node runtime dependency. The portable persistence
   coordinator uses injected transport and storage; its derivation helpers
   are pure.
5. **The pi event loop is serial.** The bridge observes event order and adds
   no competing turn lifecycle.
6. **A Manager serves exactly one Session.** An Activation is never rebound;
   Project/stem resolution and activation reservations enforce exclusivity.
7. **Lazy values exist only as payload slots.** The canonical Document
   contains real values; a null body in a decoded projection means not pulled.
8. **Cancellation finalizes.** Aborted turns produce durable or pending error
   outcomes instead of silently removing entries.
9. **The bridge observes pi's turn loop.** `prompt` uses steering semantics;
   pushes report effects and RPC replies do not carry conversation state.
10. **Only selection changes attachment, and commitment is the barrier.** The
    client commits selection on the address-bearing `selection` push, never on
    the reply alone; attachment-bound commands carry the owning selection id.
11. **Reconnect replaces authority, then re-demands.** No operation history
    is retained across a WebSocket; visible lazy bodies are demanded again.
12. **The pull queue is the sole demand channel.** Components declare pending
    paths; no component demands a payload directly.
13. **Local records are disposable derived state.** Server validation and the
    authoritative snapshot determine correctness, not IndexedDB contents.
14. **Wire frames have one owner.** BridgeClient and Connection construct the
    envelopes; feature code uses typed methods and push data.
15. **The URL selects navigation.** The client does not maintain a competing
    session navigation state machine; adoption commits the resolved
    Project/stem address.
16. **Creation admission is a receipt, not an attachment.** `newSession`
    reserves its operation before creating anything, never attaches, and an
    admitted prompt can never be relabeled unsent.

## 8. Test design

Tests preserve the same boundaries used in production.

- Pure unit tests exercise `applyEvent`, `reconcile`, patch application,
  the persistence derivation (fingerprints, references, descriptions, payload
  slots), record-store authorization, watch-registry ownership, git-stamp
  parsing, and ViewModel/tree projection with hand-built inputs.
- The serialized persistence harness drives the production Manager,
  Connection, and persistence client through a JSON-round-tripped link with
  held delivery and accounting, so ordering and deferred-computation
  guarantees are tested over the real wire shape.
- Fixture-resumed integration tests use the production `createManager` path
  with injected memory services and a faux provider. They drive full turns,
  parallel tools, aborts, silent entries, navigation, recovery, Project
  activation, and collection. A patch-stream replica (`createMirrorHarness`)
  checks that replaying the manager's patch stream reproduces the canonical
  Document. This catches event ordering and seal interleavings that isolated
  reducers cannot.
- Real-Daemon WebSocket tests cover selection, creation receipts, activation
  sharing, idle GC, failure/reopen, and the attachment-free browser verbs.
- Web conversation-controller, store, pull-queue, and storage tests remain
  browser-independent where possible. The web TypeScript gate and the curated
  browser-smoke bundle protect the core/ViewModel boundary, and the IndexedDB
  adapter is covered against a real `fake-indexeddb`.

The important test oracle is convergence: a client restored from local
records and advanced by the server snapshot must equal a freshly opened
client after demanded payloads arrive. The same conversation behavior is
checked through the publisher, the serialized wire, and the browser store.

## 9. Documentation map

Read the documentation in this order: [glossary](glossary.md), this overview,
[core data model](core/data-model.md), [core persistence contracts](core/persistence.md),
[host runtime](host/runtime.md), and
[web architecture](web/architecture.md), then the [active ADRs](adr/0008-object-kernel.md)
and [activation lifetime](adr/0012-activation-lifetime.md).

The tree has two tiers. Permanent docs outside `docs/adr/` state current
mechanisms and invariants and are refreshed in place. ADRs in `docs/adr/` are
change records moving through Proposed, Accepted, and Implemented states;
once merged, their current-truth content is folded into the permanent docs
and the file is deleted — git history is the decision record.
An ADR is a historical citation, never the owner of current behavior.
