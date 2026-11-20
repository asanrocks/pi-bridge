# Incremental Sync

Incremental sync uses the durable Session file as an ordered log. The server
assigns each persisted entry an `ord`, and the web cache derives a prefix
cursor from those positions. The canonical document remains authoritative;
the cache is a disposable projection used to paint quickly and request only a
missing suffix. The Document and lazy-value rules are in
[data-model.md](data-model.md), and frame and verb details are in
[protocol.md](protocol.md).

## File position

`EntryBase.ord` is the zero-based index of an entry in the complete ordered
`SessionManager.getEntries()` result. It is a server-assigned file position,
not receive order, render order, or a transport sequence number.

`initFromEntries` assigns `ord` while bootstrapping. The entry projection's
`refresh` installs each appended suffix entry with its file position; a
wholesale list replacement re-reads from zero and reassigns every position.
An `entry_appended` event is only an invalidation hint — the entry installs,
with its position, at the next refresh. Provisional entries never have `ord`.
A stable append-only Session does not change the assigned position of an
entry.

Initial-sync construction can add `ord` to its wire projection without
mutating the canonical document. The refresh installs the same value
canonically. Rendering still follows `parentId` and branch structure;
`ord` exists for sync and cache safety.

This file-position rule matters because discovery order can differ from file
order. For example, a silent label entry can be persisted before an extension
entry that is emitted immediately. A cursor based on push order could treat the
later entry as a complete prefix and skip the silent one after reconnect.

## PrefixCursor

A `PrefixCursor` is:

```ts
interface PrefixCursor {
  sessionId: string;
  lastKnownId: string;
  entryCount: number;
}
```

`entryCount` says that records with `ord` 0 through `entryCount - 1` are
present. `lastKnownId` is the id at `ord = entryCount - 1`. The client never
stores separate cursor metadata: `computeCursor(records)` derives it from the
records it loaded for mirror seeding.

The records must have one `sessionId`, integer non-negative ords, no duplicate
ord, and every position from zero through the final record. Empty, gapped,
duplicated, or mixed-session records return `null`, which means full replace.

`validateCursor(persisted, cursor, sessionId)` accepts only when:

- `cursor.sessionId` is the current durable session id;
- `entryCount` is a positive integer no greater than `persisted.length`; and
- `persisted[entryCount - 1].id` equals `lastKnownId`.

`persisted` is the projection view's file-ordered persisted entries, the
server's only order authority for sync; a partially refreshed pi read never
reaches this check.

This catches the normal wrong-session, stale-length, and missing-anchor cases.
It is a consistency check, not authentication and not proof that a client has
not altered its local record contents.

## Initial-sync construction

`buildInitialSync(view, session, cursor)` in the Replication component
(`src/core/replication/`, whose entry wraps only the declared replica, sync,
demand, and cache-store modules) consumes the projection's typed view — the
canonical Document, persisted entries in file order, and live forms — and emits
exactly one address-bearing frame. It never re-projects pi's entry list, so an
uninstalled or stale read cannot invent an entry. The frame's envelopes are the
Protocol component's type-only contract (`src/core/protocol/contract.ts`): sync
policy names the wire vocabulary without the client that composes it.

With a valid cursor it emits a `patch` whose `session` is the supplied
`SessionRef`. The operations are, in order:

1. `add` each persisted file entry with `ord >= cursor.entryCount`, in file
   order, with lazy fields stripped;
2. `add` each live form whose entry pi has not persisted yet, under the id it
   already carries; and
3. `replace /status` with current status.

The status replacement is unconditional, so this patch is multi-operation and
never joins a compacted run. Live forms are supplied even when the cache already
contains a persisted prefix, because later streaming patches target them.

With no cursor or an invalid cursor it emits a `replace` whose `session` is the
same `SessionRef`. The document contains every eligible persisted entry with
its file `ord`, every live form, and current status and scoped models. This
frame is also the cache repair input.

### Mid-turn attach

A message's entry id is public from its first event, before pi persists it, so
a mid-turn document and the persisted entry list agree on identity. A
persisted entry is sent as its sealed projection; an entry pi has not stored
yet is sent as its live form. There is no pairing step, no provisional name to
translate, and no later `move`: sealing replaces the entry under the same id.

The host attaches a Connection synchronously after cursor validation and sync
construction. Initial sync is emitted before later live patches on that
Connection. On the client, a Project/session switch can seed a candidate mirror
from cache; the candidate is promoted only when the target initial-sync frame
names the target `SessionRef`. Old-session state remains active until that
promotion, and a failed open discards the candidate.

## The Mirror

A Mirror is the synchronized client-side replica of one Document, the
[glossary](../glossary.md)'s bound word for it. The Replication component's
`Mirror` port (`src/core/replication/contract.ts`) declares all of it once: the
state (the Document, the `revision` a consumer gates re-projection on, and the
attachment `generation` its frames belong to), the frame admission, the pull
reply's admission check, the demand read, and the pull merge. `DocumentMirror`
implements that port; nothing else declares the surface.

The port publishes nothing and schedules nothing. Its one decision is
`applyFrame`, and it returns the outcome (`applied` or `dropped`), so the
transport that received a frame holds no admission rule of its own: a `replace`
and a cursor-aware `patch` establish the generation, a live `patch` applies
only while it matches, and a Mirror with none established (a cache seed)
admits no live frame. `admitsGeneration` is that same comparison for a `pull`
reply, which names the generation current when its request was admitted.
`applyReplace` installs a document the transport did not deliver — a promoted
candidate, a boot seed — and leaves the generation untouched, because such a
document replicates the stream the Mirror already holds.

Publication belongs to the placement: a browser flush reads the state and
writes `PublishedMirror` — the document and revision — as one publication. A
publication never claims an observation, which is why the attachment generation
is not part of it.

## Cache projection policy

The pure policy is the Replication component (`src/core/replication/`), the
same component as the client mirror and initial-sync planning. Its storage
interface is `EntryCacheStore`, with an in-memory implementation for tests and
environments without browser storage.

- `entryForCache(entry)` accepts only the persisted lifecycle and returns the
  cache's own representation: `isSealed: true`, its `ord`, and every lazy field
  null. The representation's types carry those null forms, so a filled thinking,
  tool-argument, tool-result content, or details value is not assignable.
  Thinking, tool-call arguments, tool-result content, and tool-result details
  are always `null`; pull responses are never persisted.
- `decodeCacheRecord`/`decodeCacheRecords` validate stored records at the
  IndexedDB boundary: the record's schema (session key shape, integer `ord`,
  entry id/ord agreement) and the entry's, then the key relations no shape can
  state (`entry.id` equals `entryId`, `entry.ord` equals `ord`, the row belongs
  to the session that was asked for). A stored record is never cast into the
  typed representation: a record that fails validation is dropped, which at
  worst costs a cursor and yields a full replacement.

  The entry check is the *entry schema narrowed*, not a second field-by-field
  copy of it: `protocol/cache-record.ts` intersects each persisted wire form
  with the seal, the position, and the stripped lazy fields, and
  `wire-conformance.ts` asserts that the result stays a subset of `CacheEntry`.
  Decoding therefore lives beside the schemas it is built from, while this
  component owns the policy that produces the records (`ADR 26`: a projection
  is not a second model). A row carrying a key the projection does not declare
  — an older cache format — is dropped rather than half-trusted.
- `planCacheWrites(sessionId, before, after)` selects changed or new sealed
  entries with an `ord`, excludes every unsealed entry, strips lazy fields,
  and returns records ordered by `ord`. It uses structural sharing to skip
  unchanged entries. A change that only fills a lazy field produces no cache
  write because its projection is unchanged.
- `cacheRecordsOfDocument(sessionId, doc)` creates the complete ordered record
  set for replace repair, with the same sealed-and-ord filter.
- `statusHintOfDocument(doc)` selects name, model, thinking level, and context
  usage as a paint hint. It is not canonical status.
- `seedDocument(records, statusHint)` reconstructs entries in ord order,
  derives leaf/name/model/thinking/stats from them, then overlays defined hint
  fields. It does not seed scoped models; initial sync supplies those.
- `computeCursor(records)` derives the prefix cursor described above.

The web connection pipeline applies `planCacheWrites` to the last
cache-written document for that `sessionId`, then writes all records implied by
one server patch. A full `replace` uses `cacheRecordsOfDocument` and repairs
the entire session, including removal of stale suffix records. This per-session
base is necessary because structural-sharing comparisons across two different
Session documents would make every entry appear changed.

## IndexedDB boundary

The policy is pure and browser-safe. The IndexedDB adapter is the web-side
exception at `web/src/infra/persist/entryCache.ts`; it is not part of core.
It stores entries under `[sessionId, ord]` in the `entries` object store and
stores status hints in a `sessions` object store. Incremental writes use one
read-write transaction. Replace repair deletes the session's old records and
inserts the replacement set in one transaction, so failure leaves the old
state rather than a partially repaired prefix.

The adapter loads a session's records and hint together, sorts records by
`ord`, validates every stored record through the core decoder, and falls back
to an in-memory store when IndexedDB is unavailable or cannot open. A missing,
failed, or invalid cache read simply omits the cursor; the server then sends a
full replacement. Cache availability never changes server behavior or
correctness.

## Cache trust, version, and retention

The cache is untrusted derived state. It can be absent, stale, incomplete,
behind another tab, or locally corrupted. It is not a security boundary and
never overrides canonical status, scoped models, or durable entries. A valid
cursor is only a normal-client consistency optimization; the server still
validates its session id, length, and anchor.

The IndexedDB schema is versioned. The current adapter opens the
`pi-bridge-cache` database at its format version and recreates both object
stores on an upgrade, which evicts all cached sessions when the projection or
storage format changes. The stored session metadata carries the format version
alongside the status hint. This is deliberate wholesale invalidation rather
than attempting to migrate entry projections.

There is no per-session or per-entry eviction policy in the adapter. Records
remain until a full replace removes that session's stale suffix, the cache
format is invalidated, storage is cleared, or a future retention policy is
introduced. An in-memory fallback is disposable and may lose all records on a
reload; that only changes a delta into a full replacement.

Across tabs, IndexedDB serializes transactions and every normal writer stores
the same deterministic lazy-stripped value at a given `(sessionId, ord)`.
A shorter valid prefix or a failed write is repaired by a later patch or full
initial sync; the server and other mirrors do not depend on the cache.

## Convergence rules

The convergence path is:

1. load records and a hint for the addressed `sessionId`;
2. derive a cursor and seed a mirror when the records form a valid prefix;
3. open the Project/stem with that cursor;
4. apply the address-bearing delta patch or replace snapshot;
5. make current server status and scoped models authoritative;
6. write sealed, ord-bearing projections through the cache policy; and
7. issue fresh lazy pulls for visible fields.

A successful delta adds only the missing persisted suffix plus current live
forms and full state. A full replacement repairs the cache and mirror from the
server. A live form never reaches cache storage, and the cache policy accepts
only the persisted lifecycle (`isSealed: true` with its `ord`); the IndexedDB
adapter validates stored records at that boundary instead of trusting an old or
corrupt shape. These rules make the cache a performance projection while the
server Document remains the sole synchronization authority.
