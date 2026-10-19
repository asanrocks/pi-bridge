# Persistence contracts

The browser-safe module `src/core/persistence.ts` declares the seam between
the application and conversation data: fetching, observation, selection,
creation, and local storage. It is types plus pure helpers — no I/O, no
mutable state. The behavior these shapes describe is specified by
[ADR 17](../adr/0017-conversation-persistence.md); this page states the
contract model the types encode.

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

## Descriptions and payloads

`EntryDescription` carries what a projection needs before it needs bodies:
recovery facts (stop reason, tool linkage, error flag, whether text is
nonempty), labels, names, summaries, usages, and a `layout` of content slots.
Each slot has a `PayloadKey`; positional keys identify positions, not block
identity, so a reordered layout replaces keys even at retained indices.
Tool-result `content`/`details` and system-prompt `sections` have fixed keys.

`PayloadResult` distinguishes `unavailable`, `loading`, `available`,
`failed`, and `removed`. Empty strings, empty arrays, and JSON null are
loaded values, never "unavailable". Descriptions carry no bodies, so opening
history never fetches payloads solely for previews.

## Observation

`observe` registers and delivers exactly one `ObservationSnapshot`
(metadata plus the complete index), then ordered `ObservationChange`s:
`index`, `metadata`, `availability`, `seal`, `abandoned`, and
`source_failure`. A `seal` is one atomic transaction that publishes final
metadata, layout, authoritative payload replacements, and removals; pending
values not explicitly replaced are discarded.

`Freshness` records how much a local value can be trusted (`cached`,
`current`, `disconnected`, `suspended`, `unconfirmed`). Observation never
grants permission to execute commands.

## Handles, selection, and creation

A `SessionHandle` owns local reads, listeners, and payload demand — not
attachment. `fetchPayload` reads one stated revision without subscribing;
`watchPayload` owns independently releasable demand. Releasing one handle
preserves other owners.

Only `selectSession` changes attachment, and it is serialized and atomic:
preparation completes before the swap, a failed preparation preserves the
previous selection, and a cancellation after commitment leaves nothing
selected (never an automatic restore). `SelectionResult` records those
outcomes.

`createSession` returns a `CreationOperation` whose outcome is pi's
first-prompt admission — independent of selection, never retracted by later
execution failure. Admission is `admitted`, `rejected`, or `unknown`;
`resolveCreation` may later confirm an unknown receipt and never turns a
missing receipt into a rejection.

## Storage

`PersistenceStorage` separates the conditional index from immutable
description and payload records. `IndexHead` carries an opaque, never-reused
token and a `present` flag, so an explicit deletion tombstone is
distinguishable from never-created storage. `writeIndex` checks the expected
head and atomically publishes a fresh token, or returns the winning index on
conflict. Descriptions and payloads are keyed by final representation
fingerprint and cannot change the current index.
