# Persistence contracts

The browser-safe module `src/core/persistence.ts` declares the seam between
the application and conversation data: fetching, observation, selection,
creation, and local storage. It is types plus pure helpers — no I/O, no
mutable state. This page is the current truth for the behavior the types
encode.

## Data by lifetime

Four kinds of data have different contracts:

| Data | Contract |
| --- | --- |
| Session metadata | Mutable current values; cached values are hints |
| Entry reference index | Complete lightweight membership and ancestry; a sealed prefix is resumable |
| Entry descriptions | Kind-specific metadata and content layout; immutable when sealed |
| Payloads | Requested separately; mutable while pending, immutable and cacheable when final |

## Entry references

The index is the whole membership list, not a page. Every entry is one
`EntryReference`:

- `PendingEntryReference` has a monotonic `revision`; its `parentId` and
  `timestamp` are provisional and it never has a file position `ord`.
- `SealedEntryReference` has an authoritative `timestamp`, an `ord` (the
  zero-based file position, which differs from branch order), a
  `RepresentationFingerprint`, and the cumulative `PrefixFingerprint` that
  includes it.

`ord` is file order; branch structure is `parentId`; leaf selection is
metadata. A pending reference that seals keeps its id, so entry-level client
state survives the seal.

## Content revisions

A sealed entry carries a `RepresentationFingerprint`: SHA-256 over canonical
JSON of the complete bridge representation plus the representation version.
Canonical JSON sorts object keys recursively, preserves array order, drops
`undefined`, and excludes `ord` (file position is sync metadata, not content).
Deferred payload slots are part of the value, so a changed body invalidates
the revision. Schema changes advance the version, and old fingerprints then
cannot fill new records.

A `PrefixFingerprint` extends a cumulative chain seeded with the session id
and version; each link adds the ordinal, entry id, and representation
fingerprint in an unambiguous encoding. A cursor that carries the chain's head
validates a whole prefix without fetching descriptions or hashing client
payloads. `deriveIndex(sessionId, entries)` walks the canonical entries in
`ord` order to produce the sealed references with their revisions, then the
pending references (no `ord`); an unchanged reopen reproduces every
fingerprint.

## Descriptions and payloads

`EntryDescription` carries the entry's non-body fields (`fields`) as well as
what a projection needs before it needs bodies:
recovery facts (stop reason, tool linkage, error flag, whether text is
nonempty), labels, names, summaries, usages, and a `layout` of content slots.
Each slot has a `PayloadKey`; positional keys identify positions, not block
identity, so a reordered layout replaces keys even at retained indices.
Tool-result `content`/`details` and system-prompt `sections` have fixed keys.
`fields` is the decode authority: reference + `description.fields` + the layout
payloads reconstruct the entry exactly, and the round trip is tested for every
entry kind. `SessionMetadata` names the selected `leafId`, so leaf selection
travels as metadata rather than index membership.

`PayloadResult` distinguishes `unavailable`, `loading`, `available`,
`failed`, and `removed`. Empty strings, empty arrays, and JSON null are
loaded values, never "unavailable". Descriptions carry no bodies, so opening
history never fetches payloads solely for previews.

## Observation

`observe` registers and delivers exactly one `ObservationSnapshot`
(metadata plus the complete index) at a publisher `version`, then ordered
`ObservationChange`s: `index`, `index_delta`, `metadata`, `pending`,
`availability`, `seal`, `abandoned`, and `source_failure`. `index` carries the
complete array for a change that cannot be expressed incrementally (bootstrap,
history rewrite, pending reorder); `index_delta` carries ordered steps
(`add`, `replace`, `remove`, and `revision` for a content-only advance), and
`applyIndexOps` is the one applier — a delta and its full result are
interchangeable, and applying the steps yields exactly the publisher's index.
`pending` reports a pending entry whose body advanced without a visible
description change; it exists so payload watches re-read, and the reference
revision travels in the index delta. A `seal` is one atomic transaction that
publishes final metadata, layout, authoritative payload replacements, and
removals; pending values not explicitly replaced are discarded. Each
transaction names the version it was computed from, so a client that applied a
newer snapshot drops it and no stale index can regress the view.

Metadata is derived, not event-driven: the host reads the session's mutable
current values from the canonical Document at drain time and delivers a
`metadata` change only when the value actually changed. A status-only change
(a streaming flip, a steer enqueue, an in-flight tool anchor, a rename, a
leaf move) therefore publishes without touching the index, and a burst that
flips a value back and forth before delivery collapses to the final value.
The daemon assigns the session address at activation registration, before any
connection can attach or observe, so live metadata transactions carry the
`SessionRef`.

### Payload watches

`createWatchRegistry(source)` owns per-`(entryId, key)` demand for one
persistence instance. The first owner starts the backing watch; later owners
join it. Releasing one owner leaves the others active; the last release stops
the backing watch, and late frames for that slot are ignored. The backing
watch reports whether the slot is `live` (a pending entry): an `available`
value streams while live and is terminal for a sealed one-shot. A terminal
result — a seal's authoritative value, `failed`, or `removed` — is delivered
once and ends the watch, and re-acquiring the slot afterwards starts a fresh
baseline. A one-shot `fetchPayload` never creates a watch. A throwing listener
is isolated: it is reported, never propagated, and never breaks the other
owners' delivery. The portable client keeps one registry per session for the
whole persistence instance, so two handles are independent owners of one host
watch.

`Freshness` records how much a local value can be trusted (`cached`,
`current`, `disconnected`, `suspended`, `unconfirmed`). Observation never
grants permission to execute commands.

## The portable client

Storage reads and writes of descriptions and payloads have batch forms
(`readDescriptions`, `putDescriptions`, `readPayloads`, `putPayloads`): one
storage transaction per read set, so a cold load does not pay thousands of
serialized round trips. The portable client uses them for `fetchEntries`,
`fetchPayloads`, and the local view.

Storage also carries the session **metadata hint**: mutable current values
(name, model, thinking level, streaming flags, usage, leaf), written
best-effort on each index change and readable without the network. It is never
index membership, and a server snapshot always supersedes it.

`restoreSession(address)` builds a handle from local records plus that hint and
never touches the network: the address index resolves the durable id, the
persisted sealed index supplies membership, and the hint supplies status. It
returns null when the address is unknown or no hint exists, because without
metadata there is no renderable Document. The handle's `localView()` returns
everything held locally — the index plus whatever descriptions and payloads
are stored, keyed by `payloadSlot` — for the projection layer to paint before
the wire answers. A cached handle reports `cached` freshness; observation or
selection is what establishes a boundary, and an offline `fetchPayload`
reports the retrieval failure rather than fabricating a body.

`createPersistenceClient(client)` is the application's conversation-data
boundary over a `BridgeClient`. `fetchSession` opens/attaches the address and
waits for its address-bearing initial sync, then returns a `SessionHandle`.
The handle caches the index and metadata (recomputed from the mirror on every
push), serves `fetchEntries` and `fetchPayload`, owns payload watches through
the registry, and delivers `observe` events (one snapshot, then index and
metadata changes). `selectSession(null)` detaches and releases the previous
handle. `createSession` returns a `CreationOperation` whose admission is
`admitted`/`rejected`/`unknown`, and `resolveCreation` answers from the
instance's in-memory receipts.

With storage and an address index, `fetchSession` reads the local baseline
first, queries the server, and authorizes against that baseline. A conflict
re-reads storage and re-requests the snapshot (bounded); if it persists, the
handle is still created — the in-memory view is authoritative and readable —
with storage left suspended until the next validation.

`fetchEntries` accepts only snapshots whose reference matches the requested
revision exactly (sealed: ordinal and representation; pending: revision), and
persists a description only when it matches the entry the mirror currently
holds at that representation. `fetchPayload` trusts the returned reference:
a value is delivered at the authority's revision and cached only when sealed,
under the returned representation, so a delayed reply across same-id content
replacement cannot fill the wrong record.

## Handles, selection, and creation

A `SessionHandle` owns local reads, listeners, and payload demand — not
attachment. `fetchPayload` reads one stated revision without subscribing;
`watchPayload` owns independently releasable demand. Releasing one handle
preserves other owners.

Only `selectSession` changes attachment, and it is serialized and atomic. The
client reads the target through `fetchSession` first (no live coverage), then
the host prepares the activation — verified history, snapshot boundary — while
the current attachment stays live. Commitment is the address-bearing
initial-sync frame carrying the attempt's `selectionId`; the client commits
its own state on that barrier and never on the reply alone. A failed
preparation preserves the previous selection.

Switching suspends the previous handle rather than releasing it: observation
and server watches are dropped, queued and later frames are ignored, retained
demand is remembered, and its metadata becomes `suspended`. `resume()`
re-registers observation against a fresh snapshot and re-acquires retained
demand under a new baseline, so content sealed meanwhile resolves to its
final value under the same id (stable ids: the seal keeps the id).
A release acquired before the suspension stays valid: it drops the owner's
retained demand, and after a resume it releases the re-acquired watch.

Selection ownership belongs to the persistence instance, not an individual
handle: releasing the selected handle promotes another live owner of the same
session — the attachment and its selection identity are unchanged, so the
inherited binding still authorizes commands — and only the last owner's
release detaches, without cancelling the run. `selectSession(null)` suspends
and detaches, keeping the handle readable.

Cancellation is operation-scoped, idempotent, and serialized with commitment:
`before_commit` prevents the swap (the previous handle is untouched),
`after_commit` detaches the committed target and selects nothing (the previous
attachment stays stale and suspended, never automatically restored), and a
cancelled attempt can never detach a newer selection. The client cancels an
attempt whose target handle is released while it is in flight.

An outcome lost to transport failure is `unconfirmed`: `selection()` reports
it, attachment-bound mutations must not run, and further selections are
refused until the fence clears. It clears only on server evidence, never a
local guess: the barrier naming the attempt (the host sends it before the
reply, so a seen barrier commits even when the reply is lost), or
`resolveSelection()`, which asks the connection what actually owns the
attachment (`currentSelection`) — adopting the target when the attempt's
operation owns it, the previous selection when the host still holds it and
the attempt is neither committed nor in flight, and nothing otherwise. A
transport that cannot answer leaves the fence standing; a replacement client
instance is the recovery path. A transport close also marks the selected
handle `disconnected` and drops its live demand. Attachment-bound mutations
carry the expected `selectionId`; the host rejects a command whose id no
longer owns the attachment before it has any effect.

Selections are serialized through one queue, and a queue position can be
**reserved** before its selection is known: `reserveSelection()` returns a
`SelectionReservation` that holds the queue — later selections wait behind it
— until it is filled with `select` or released with `cancel` (idempotent; a
settled reservation rejects a later `select`). This is the create-and-select
contract: the position is reserved at initiation, so a selection issued while
admission is still in flight runs behind the creation's selection instead of
overtaking it, and a pre-admission rejection or unknown outcome releases the
position. The reserved selection runs the same task body as `selectSession`,
so fences, barriers, and cancellation behave identically at either position.

`createSession` returns a `CreationOperation` whose outcome is pi's
first-prompt admission — independent of selection, never retracted by later
execution failure. Admission is `admitted`, `rejected`, or `unknown`;
`resolveCreation` may later confirm an unknown receipt and never turns a
missing receipt into a rejection.

The operation id is the daemon's receipt key. The client mints it globally
unique across instances, tabs, and reloads, so one client's operation can
never collide with another's live receipt. `newSession` reserves it before
creating any activation, so an equal repeat request joins the original attempt
rather than starting a second one, while conflicting input for the same id
fails. The receipt is retained for the daemon lifetime: another connection can
confirm an outcome ours lost, and a missing receipt after a daemon restart is
`unknown`, never `rejected`. Admission does not attach — selection is the
separate, explicit step — and an unattached admitted run arms ordinary idle GC,
so having no viewer cannot leak it. A refused admission disposes the empty
activation; nothing else can turn an admitted prompt into a rejection. The
admitted handle is `null` when the session could not be read yet (transport
loss right after admission); the receipt still confirms admission and
`fetchSession` can open it later.

## Storage

`PersistenceStorage` separates the conditional index from immutable
description and payload records. `IndexHead` carries an opaque, never-reused
token and a `present` flag, so an explicit deletion tombstone is
distinguishable from never-created storage. `writeIndex` checks the expected
head and atomically publishes a fresh token, or returns the winning index on
conflict. Descriptions and payloads are keyed by final representation
fingerprint and cannot change the current index.

## Local records

`createSessionRecordStore({ storage })` owns a session's *persisted* records:
the sealed index, final descriptions, and immutable payloads. It is the only
writer of local conversation records, and it never writes through a pending
entry.

Writes are authorized explicitly. `authorize(sessionId, index)` runs against a
server-validated snapshot: it reads the stored head, compares the stored
prefix with the confirmed history one entry at a time (id, ordinal,
representation), and either adopts the stored prefix, bootstraps an absent
index from the confirmed history, or repairs membership by replacing it. A
bootstrap writes references only; descriptions and payloads stay demand-driven.

A seal persists in one serialized step: one conditional index mutation, then
the final description and the authoritative payload replacements. Only values
the final layout still contains are stored, so a pending partial is never
promoted; removed keys are deleted. An entry that arrives already sealed
(a fast turn, a resumed entry) persists its reference and description the same
way, leaving unrequested bodies for a later fetch.

The mutation is `append` when the seal continues the persisted chain, and
`replace` with the confirmed prefix when it does not (a resumed session or an
earlier skipped write). Each committed write returns the new head, which
authorizes the next contiguous append without another server query. A conflict
changes nothing, adopts the winner as the baseline, and suspends index writes
until the next `authorize`; a seal arriving while suspended is dropped and its
in-memory value remains readable. A storage error is reported, never thrown,
and does not advance the head.

Restore returns the stored sealed references and a `PrefixCursor` derived from
the persisted head, so a cursor can only acknowledge a successfully written
contiguous prefix. Immutable descriptions and payloads are keyed by the final
representation, so a changed representation under an unchanged id simply
misses them; matching records survive a membership repair.

The browser adapter (`web/src/infra/persist/persistenceStorage.ts`) runs each
mutation in one IndexedDB transaction over the head and reference stores: the
compare-and-set check, the mutation, and the fresh head commit together, so an
aborted transaction publishes neither a new head nor partial membership. It
opens eagerly so an unavailable or blocked database fails once, at creation,
and the record store degrades to a readable memory-only session. Payload
absence is `undefined`; a stored JSON null is a loaded value.

`createMemoryPersistenceStorage(db)` is the reference adapter and the test
seam: several handles over one `MemoryPersistenceDatabase` behave like several
tabs, with compare-and-set on a never-reused token, contiguous append
validation, and an explicit deletion tombstone (`present: false` with a fresh
token) that blocks a stale writer from recreating the index.

## The browser's demand model

The web client consumes the contracts through one conversation controller
(`web/src/infra/state/conversation.ts`), the tab's conversation-data owner.
Its decoded Document is the read-only projection of `buildSessionDocument`
with `allowMissingPayloads`: an unfetched block decodes as a typed shell —
the block carries its type (tool-call identity from the description's
linkage) with null body fields, the field-level lazy convention the
ViewModel and render layer consume — and the missing slots are reported so
demand still drives them. A strict caller (completeness accounting) keeps the
default and gets a null Document until every required body is loaded.

Demand mirrors the eager/lazy wire split the controller replaced:
descriptions for every index entry arrive in one cache-first batch (the
Document carries the whole session — branch graph, git stamps, history);
text, image, and tool-call block bodies are eager (the transcript, action
summaries, and recovery facts render from them — the layout's block types
decide, so thinking stays lazy); thinking, tool-result content/details, and
system sections arrive through the pull queue's field paths, mapped by
`payloadKeyOfFieldPath`.

Eager bodies are scoped to the **rendered path** — the ancestry of the rendered
leaf — because that is what the transcript shows; the whole index would fetch
every branch's bodies. Sealed eager slots ride one `fetchPayloads` request (a
cold load is one round trip, not one per slot); a pending slot is a live watch
that streams and ends at its seal. A rendered-leaf change (a branch peek)
re-scopes the path and demands its bodies.

## Cost model

Three costs are bounded independently, and the tests pin each:

- **Per streamed update:** an `index_delta` revision step, a `pending` signal,
  and a payload splice. None carries the accumulated body or the history, so
  the cost is the envelope, not the session.
- **Per cold activation:** one representation hash and one prefix link per
  newly sealed entry. A cached chain for an unchanged session file removes even
  that, and storage reads are batched (one transaction per read set).
- **Per projection:** publishing is coalesced on a delivery window, so the
  token cadence is decoupled from the frame and render cadence.
