# ADR 17: Conversation Persistence and Explicit Seal

**Status:** Proposed. This is the design and implementation plan, not shipped
behavior. The checklist tracks implementation.

## Decision and scope

Replace DocumentMirror as the application's conversation-data boundary with
one browser-safe persistence implementation shared by headless tests and the
web client. It owns fetching, observation, synchronization, local storage,
and reconnect. Pending entries and seal remain public domain concepts.

Separate data by lifetime:

| Data | Contract |
| --- | --- |
| Session metadata | Mutable current values; cached values are hints |
| Entry index | Complete lightweight membership and ancestry; sealed prefix is resumable |
| Entry descriptions | Kind-specific metadata and content layout; immutable when sealed |
| Payloads | Requested separately; mutable while pending, immutable and cacheable when final |

The first vertical slice is **fetch → observe pending content → seal under
the same id → persist final records/payloads → recreate the client and read
locally**. Test immediate delivery and delayed subscriber computation: an
entry may start, update, and seal between deliveries without replaying every
intermediate value.

Scope includes stable ids in pi-core, the conversation protocol, server/web
wiring, and migration of lifecycle tests. Preserve branching, labels, git
stamps, steering, recovery, cancellation, and cache-first rendering.
Defer configurable cadence and client frequency hints, but separate
current-value updates from subscriber diff computation now.

Do not expand into an object router, multiple live attachments, repository
file persistence, registry synchronization, index pagination/virtual
scrolling, or a new global metadata system. Existing session metadata,
model-catalogue delivery, and Project-list pagination/broadcasts remain.

## Why this changes the current architecture

Pi allocates ordinary message ids at append time, after extension interception
and public `message_end`. Assistant event objects may be copied; parallel
tool completion order differs from append order. The bridge compensates with
provisional names, heuristic matching, seal moves, and mid-turn pairing.
The browser interprets those moves to migrate UI state and spreads pulls,
boot, cache writes, and candidate promotion across several modules.

Two failure paths also need explicit contracts: `_appendEntry` mutates
history before persistence can throw, and `Agent.handleRunFailure` can emit
a new synthetic assistant after an earlier pending message fails.
Permissive loading and activation reuse do not establish safe recovery.

Current mirror tests bypass Connection filtering/serialization and strip
lazy values when comparing results. Replace those assumptions with public
API tests that check exact payloads and intermediate lifecycle behavior.

## Public API and data ownership

Semantic signatures; TypeScript forms and wire encodings are implementation
choices:

```text
fetchSession(address) -> Session { metadata, entry references }
createSession(project, firstPrompt, options) -> Creation operation
resolveCreation(operationId) -> admission outcome
selectSession(session | null) -> selection result
fetchEntries(session, entry references) -> Entry snapshots
fetchPayload(session, entry, key?) -> Payload result
watchPayload(session, entry, key, listener) -> releaseWatch
observe(session, listener) -> unsubscribe
release(session)
```

Addresses remain `(projectId, stem)`, resolved by the daemon to `SessionRef`.
Durable `sessionId` scopes records and subsequent queries; introduce no
competing session-id routing registry.

Fetches resolve available local or server data. `observe` atomically
registers and delivers the current coherent local snapshot, then ordered
changes: index, metadata, availability, seals, and abandonment. A seal
between fetch and registration therefore appears in the initial observation.
Expose freshness, including cached, current, disconnected, suspended, and
unconfirmed selection; observation alone never establishes server coverage
or permission to execute commands.

The selected session's complete index contains:

- id, parentId, kind, and message role where applicable;
- explicit pending/sealed state and pending revision;
- authoritative timestamp and file position `ord` when sealed;
- final representation and cumulative prefix fingerprints when sealed.

Pending parents/timestamps may be provisional; pending references never have
`ord`. File order differs from branch order; leaf selection is metadata.
Descriptions supply layout, tool linkage, labels, summaries, usage, and
other kind-specific fields. Fetch off-path descriptions explicitly in
batches when features such as history previews or label resolution need them.

Each projection declares its required descriptions and exposes incomplete,
loading, or failed state until they are available:

| Projection | Required descriptions |
| --- | --- |
| Transcript | Entries on the rendered leaf path, including block layout and tool linkage; bodies follow explicit payload demand |
| Recovery | The live leaf's tail run: assistant stop reasons, block/tool-call linkage, result error flags, and whether assistant text is nonempty |
| History and labels | All user-message and label descriptions, including off-path entries; ancestry comes from the complete index |

Descriptions carry the recovery facts above without requiring payload
bodies. User-message descriptions carry first-line previews using the
existing 80-character history rule; opening history does not fetch bodies
solely for previews. Topology can render before descriptions arrive, with
explicitly unresolved previews/labels. Missing data cannot become an empty
assistant, an absent label, or a healthy recovery result; recovery actions
stay disabled until required descriptions are available and history is
current. Derived snapshots invoke existing pure functions only with their
required description set, or adapt those functions to represent missingness.

The cursor acknowledges only the contiguous **persisted sealed index
prefix**, independently of descriptions/payloads. For example, 100 stored
references and 10 descriptions acknowledge 100 references; the other
descriptions still require `fetchEntries`.

Published snapshots use structural sharing and never mutate. Neither
snapshots nor subscriber baselines may retain mutable upstream values,
including nested arguments/results. Loading content changes cache
availability, not a sealed domain value. Enforce ownership without computing
wire diffs on every event.

Payload results distinguish unavailable, loading, available, failed, and
removed; empty strings/arrays and JSON null are loaded values. Removed means
the authoritative layout no longer contains that key.

## Entry lifecycle

### Stable ids and seal

Pi-core reserves the eventual id before the first entry-bearing public event
and appends under that id. Carry it in session-event metadata, not provider
messages. Reservation changes neither durable leaf, parent, nor `ord`;
actual append order determines those. Collision checks cover reservations
and appended ids.

Apply this to ordinary user/system/assistant/custom messages. Top-level tool
results reserve at execution start and reuse the id through updates and
result persistence. Nested calls embedded in an outer result gain no
fictional history records. Do not correlate assistants solely by object
identity, content, or a singleton id reused across attempts.

Preserve extension interception and public event ordering. After successful
append, publish one authoritative record notification; extend
`entry_appended` to ordinary messages as the starting point. It seals an
existing pending id or inserts a sealed record directly. Cover direct
custom, bash, extension, and `AgentSession` metadata paths (model and
thinking-level changes, session info, labels, compaction, branch summaries)
without duplicate publication; appends made outside `AgentSession` remain
reconcile-discovered.

Authoritative notifications drain in append order. Enqueue each successful
append before invoking observers; reentrant appends enqueue behind the
current record so every subscriber receives parent E before child F.
Isolate and report observer exceptions without failing the append, blocking
other subscribers, rolling back history, or entering store failure. Apply
the same delivery isolation to abandonment/source-failure notifications.
Pre-append extension interception retains its failure behavior.

**Seal is atomic and independent of turn completion.** It publishes final
entry metadata, layout, valid payload keys, and authoritative replacement
values for subscribed keys. Layout includes block order/types and tool
linkage without unrequested bodies. Aggregate status/recovery retain their
existing boundaries.

Seal invalidates every pending content revision and queued delta. Pending
values not explicitly replaced are discarded, never promoted to final.
Every active watch receives its terminal final value or removal in the same
observable transaction as the layout; all pending-revision watches end.
Late pending updates are rejected and terminal redelivery is idempotent.

Positional keys identify positions, not block identity: extension reordering
requires replacement even at a retained key. If thinking block 0 becomes
text, remove its thinking payload/watch. Stable entry ids preserve
entry-level UI state; reconcile block-level state against the final layout.

Successful append is SessionManager's authority boundary, not an fsync
guarantee. Deferred initial creation and in-memory mode count as successful
appends when no write throws. Cancellation seals whatever pi successfully
records; process death may leave a recoverable unfinished history.

### Abandonment with a healthy store

Every exposed pending id must **seal or be explicitly abandoned**. Release
reservations at that terminal outcome; unexposed reservations need no public
transition. Session replacement and run exit must account for exposed ids.
Abandonment has no successful append, `ord`, or durable records/payloads.
A successfully recorded aborted entry seals normally.

AgentSession tracks exposed reservations and successful appends per run.
Before `Agent.handleRunFailure` publishes fallback B, an explicit low-level
failure boundary abandons exposed, unappended items from failed execution A,
invalidates their revisions, and releases reservations through an ordered
session notification. Also sweep leftovers at run exit, including fallback
failure and direct continuations outside the prompt wrapper. Update cleanup
bookkeeping before fallible public notification; cleanup is idempotent and
never abandons appended history or seals it twice.

The host atomically removes abandoned members and dependent unappended live
items, discards partials/queued delivery, and restores valid leaf/ancestry.
Watches and reads of abandoned references receive terminal abandonment,
not endlessly retried unloaded values. Retain terminal id/revision rejection
state for the run/attachment lifetime to prevent resurrection.

An observer of A sees abandonment before fallback B. A delayed subscriber
may see only B's final insertion plus terminal outcomes for outstanding
demand; never publish phantom A afterward. Pending tombstones stay
in memory. Healthy-store fallback may append B under its own id; store
failure instead suppresses fallback persistence entirely.

### Failed append and source termination

On a persistence exception, roll back the candidate's history/index entry,
reservation, leaf, and other append bookkeeping, including helpers that
change the leaf before `_appendEntry`. Preserve earlier successful entries
and emit no seal. Because a write may have partially succeeded, latch the
first error and make SessionManager failed/read-only before propagating it:
reject further appends and authoritative reconciliation/sync.

AgentSession enters terminal store failure before another callback can
append, aborts the low-level agent, clears continuation intent, and emits
one source failure. It must not await its own run inside the failing
listener. Guard synthetic fallback and other in-flight callbacks against
reservation, extension interception, persistence, public entry publication,
or reconciliation; direct extension append attempts fail before mutation
or I/O. No second session-file write may follow through the failed store.

Failed-run finalization skips retry, continuation, before-settle/write-capable
shutdown callbacks, and queued custom/bash flushes. Resolve idle waiters and
report the latched error. The bridge uses idempotent **non-writing disposal**:
await settlement outside the listener, unsubscribe, and release resources
without ordinary abort/finalize/flush paths.

The daemon immediately marks the activation ineligible, cancels GC, sends
terminal source failure, detaches affected Connections, and broadcasts
registry removal without a successful settle. Clients retain readable stale
sealed data, invalidate pending items, and become unselected.

Hold address and session-id ownership through disposal. Concurrent opens
join cleanup, then share one fresh verified activation. Cleanup failure keeps
an ineligible reservation and returns a recovery error. Never reuse the
failed Manager or automatically reopen/retry its prompt.

### Verified reopening

Use a verified loader for activation creation and dormant conversation
reads, before permissive loading or migration can alter evidence. Keep the
existing permissive API for other consumers.

1. Parse every nonblank record; validate header, supported entry envelopes,
   unique ids, and references below. Check syntax before supported legacy
   migrations, then validate their output. Never skip malformed complete lines.
2. Preserve complete valid records, including a final record without newline;
   normalize its delimiter before appending. A complete record from a failed
   write becomes authoritative only through verified reopen.
3. Repair **only an incomplete, unterminated final JSON fragment** after a
   verified prefix with valid header. Save an exact uniquely named recovery
   copy outside `.jsonl` discovery, truncate to the last complete boundary,
   reverify, and report the repair/discarded bytes.
4. Refuse invalid headers, malformed newline-terminated records, structurally
   invalid complete records, earlier corruption, moving files, or failed
   backup/repair/normalization/revalidation. Never replace invalid initial
   creation with an empty session. General reconstruction is out of scope.

Reference validation follows purpose, not a universal foreign-key rule:

| Field | Rule |
| --- | --- |
| `parentId` | Null or an earlier local entry; allow multiple null roots, reject missing/forward/self parents and cycles |
| Compaction `firstKeptEntryId` | Self or an earlier ancestor on its parent path; reject missing/forward/off-path boundaries |
| Branch-summary `fromId` | Nonempty historical id or `root`; exported history may omit its target |
| Header `parentSession` | Optional provenance path; do not require or open the source |
| Label `targetId` | Earlier local entry, not necessarily an ancestor |
| Context-edit `targetId` | Earlier editable ancestor, matching pi's append-time rules |
| Tool-call ids and custom/extension fields | Validate declared shapes; separate namespaces and opaque provenance are not entry ancestry |

Extend this table for new reference fields. Missing historical targets make
dependent UI actions unavailable; they do not excuse broken ancestry.
Successful reopen recomputes fingerprints, invalidates old attachment
generations, and derives recovery from verified records. Lost partials are
neither promoted nor replayed.

## Session selection and creation

### Handles, attachment, and cancellation

A persistence instance owns at most one selected live session per connection.
Handles own local reads/listeners/demand, not attachments. Fetching or
observing an unselected session uses local or session-scoped one-shot reads;
it neither selects nor claims live coverage.

Only `selectSession` changes attachment. Serialize attempts. Prepare B's
activation, verified history, and snapshot/watch boundary while A stays live.
Finish fallible preparation before atomically swapping attachments; emit B's
address-bearing initial-sync barrier with the selection operation id.
The client commits selection, freshness, and watch routing atomically on
that barrier, unless cancelled. Preparation failure preserves A; failure
after commitment belongs to B and never restores A automatically.

On switching away, A's handles remain readable/stale and their live demand
is suspended, not released or failed. Stop server watches and reject queued
old-generation delivery. Unselected watches are also suspended. Reselecting
A refreshes index, pending state, and metadata before resuming under a new
generation; demand for an entry sealed meanwhile resolves directly to final
value/removal. Handles retain demand, not server activation liveness.

Selection belongs to the persistence instance, not an individual handle.
Releasing one handle preserves other owners; releasing the last selected
handle or selecting null detaches without cancelling the run. Disconnect
suspends demand; reconnect restores only the selected session. Terminal
source failure ends old demand instead of retrying execution.

Releasing the last target handle during selection cancels that operation:

| Server outcome | Client result |
| --- | --- |
| Cancel before swap | Preserve A and its watches |
| Cancel after B committed | Detach B; select nothing; A stays stale/suspended |
| Disconnect before cancellation acknowledgement | Reject with unconfirmed outcome; clear selection, mark A stale, and do not auto-select A/B on reconnect |

Cancellation is server-serialized with commitment, operation-scoped,
idempotent, and cannot detach a newer selection. Retain an operation
tombstone: late B barriers reconcile control state but cannot publish B or
start watches; evidence of commitment marks A stale and completes detach.
Reject the selection promise with a distinct cancellation outcome after
acknowledgement, never success for a released target. While unconfirmed,
disable attachment-bound mutations. Start later selections only after
reconciliation or replacement of the closed old transport.

### Creation and first-prompt admission

`createSession` immediately returns an attachment-independent operation.
Admission has three outcomes:

| Outcome | Meaning and composer behavior |
| --- | --- |
| Admitted | Pi accepted the first prompt. Return SessionRef and an initially unselected handle; consume only the original draft revision, preserve newer edits, and offer opening the session if selection fails |
| Rejected | No first prompt was admitted. Dispose empty activation; restore the saved draft only where its scope/revision still applies; retry uses a new operation |
| Unknown | Confirmation was lost. Preserve an unconfirmed submission/draft; resolve the receipt on reconnect without resending; explicit resend requires resolving or acknowledging uncertainty |

Admission is pi's first-prompt admission, not first seal, selection, or run
completion. Later execution/source failure cannot retract it. Retain and
publish the receipt before selection; it permits fetching a handle even
after release or without ever selecting.

The Project-home convenience flow has separate admission and selection
promises. Remove hidden attachment from `newSession`; after admission,
selection delegates to `selectSession`. Create-and-select reserves one
selection-queue position from initiation while A remains selected;
pre-admission rejection releases it. Creation alone does not enter the queue.

Cancelling view intent during admission cancels queued selection, not a
creation request already sent. Continue tracking admission. After admission,
view cancellation/release/selection failure/socket loss cannot dispose the
run merely because it has no viewer; daemon streaming/idle-GC rules apply.
Selection cancellation follows the table above without automatic restoration
or resubmission.

Assign a client operation id bound to project, prompt, images, and options.
The daemon reserves it before activation creation and retains its receipt
for the daemon lifetime despite connection loss. Equal repeated requests
join; conflicting input fails. `resolveCreation` only queries. Receipts
identify the daemon lifetime; after restart a missing old receipt is
unknown, not rejection. This provides no durable exactly-once guarantee.

Before sending, the composer records operation id and original draft
scope/revision independently of route/selection. Unknown markers survive
reload through the draft adapter, even when image/body recovery is limited;
keep that uncertainty visible. Never collapse selection failure into a
boolean that restores an admitted prompt as unsent.

## Payload watches and synchronization

`fetchPayload` reads one stated revision without subscribing, even for a
partial. `watchPayload` owns independently releasable demand; share initial
fetch and one server watch per `(sessionId, entryId, key)` in the attachment.
One owner's release leaves others active; last release cancels delivery and
rejects late frames by generation. Releases are idempotent.

Every live watch establishes a fresh snapshot/update boundary even with a
cached partial; cached partials are stale until then. Reconnect restores
only owned watches. A sealed watch is a local/server one-shot ending in its
terminal result, with no remaining live server watch.

Listeners receive an initial result and ordered updates/freshness changes,
then at most one terminal seal, key removal, abandonment, or source failure.
Released listeners receive nothing further. Unsubscribing observation removes
only that listener; releasing a handle releases its owned demand, not another
handle's demand or the pi run.

The portable implementation/contracts live in `src/core/`, with injected
transport/storage; Node adapters live in `src/host/`, WebSocket/IndexedDB
adapters in browser infrastructure. Export browser-safe APIs and cover them
in browser-smoke. No browser-only persistence coordinator remains.

Pi events immediately update authoritative pending values, sealed entries,
and metadata. Subscriber synchronization computes diffs against values
actually delivered; retain current partial arguments without per-event wire
diffing. Capture immutable snapshots/baselines at ownership boundaries.
Newer query results advance the relevant baseline to avoid duplicate appends.

Use the existing WebSocket/typed RPC envelope where useful. Conversation
queries may return fetched data; mutation effects remain synchronized.
Establish snapshot/subscription boundaries without gaps before live delivery;
scope requests/replies by session and attachment generation.

Every delivered transaction must have traversable references/parents,
distinguish unloaded from missing entries, and apply lifecycle changes
atomically. Completion/errors bypass browser frame/background timers;
abort and queue clearing retain effects-before-reply. Old attachments,
abandoned revisions, and late pending values cannot overwrite current state.

Retain reconciliation for silent entries/history verification, without
heuristic seal matching. Remove ancestor guards only after original
regressions pass. Document may be plain metadata; a derived session snapshot
may feed existing pure functions but cannot be a second writable data owner.
Generic patch utilities and CompactCodec may remain; removing them is no goal.

## Local storage and reconnect

Store sealed index references, fetched descriptions, and immutable payloads
separately. Keys include session id, entry id, representation version/final
fingerprint, and payload key where applicable. Persist only authoritative
final payloads valid in final layout, including requested seal replacements;
leave unrequested bodies for later fetch. Never persist partials/removed keys.

### Representation and prefix validation

The host computes SHA-256 over deterministic JSON of the complete bridge
representation plus representation version, including deferred payloads.
Specify normalization once with projection: sort object keys, preserve array
order, include id/parent/timestamp/layout/kind-specific values, exclude `ord`.
This fingerprint is the sealed content revision carried by index references,
descriptions, key sets, and payload responses; mismatches cannot fill current
records.

Also compute cumulative prefix fingerprints seeded with session id/version,
extended with each ordinal, id, and representation fingerprint, using
unambiguous encoding. References carry their prefix fingerprint. A cursor
contains session id, version, count, last id, and prefix fingerprint;
validate all fields without fetching descriptions or hashing client payloads.
Ordinary append extends the prefix; unchanged reopen reproduces fingerprints.
Never use activation generations in immutable cache keys.

Changed content under unchanged ids invalidates the prefix: replace the
index, retain matching representations, and invalidate mismatched
descriptions/payloads and loaded/removed markers. Schema changes advance
representation version. Recognize external edits at verified reopen only;
live file watching is out of scope. Until validation, cached data is
last-known; the cache is disposable and not an authentication boundary.

### Transactional writes

Memory and IndexedDB adapters share this contract. Derive cursors only from
successfully persisted contiguous sealed references; failed index writes
cannot advance them. Description/payload failures leave availability
missing/failed without invalidating a successfully stored index prefix.
Storage errors do not undo seals or prevent authoritative in-memory reads;
return explicit retrieval errors.

Prevent stale index writes across instances/tabs through storage-level
compare-and-set, not merely process-local queues or notifications:

1. Read baseline records, session-local revision token, and index head in one
   transaction **before** the server query/validation authorizing a write.
2. Every index append/truncation/replacement/deletion/repair/creation checks
   that token/head and atomically publishes a fresh never-reused token/head
   across session/index stores. Represent initial absence explicitly and
   retain deletion tombstones to prevent stale recreation.
3. On conflict, change nothing, reload the winning index, and obtain fresh
   server validation. Never retry an old response against a fresh token or
   derive a cursor from a lost transaction. In-memory results can remain
   readable with appropriate freshness while storage catches up.

Live writes extend the history validated at the active attachment boundary.
Track received and persisted heads separately. A live seal must establish
the next ordinal and predecessor prefix fingerprint in that validated
chain; persist only a contiguous extension of the expected stored head,
using its token. Buffer seals received before bootstrap persistence finishes.

Each successful index transaction returns the new token/head, authorizing
the next contiguous queued extension in the same validated history without
another server query. Advance the persisted baseline only on success.
A conflict invalidates that write authorization and suspends mutable-index
persistence until fresh server validation against the winning storage
baseline; never rebase old queued seals onto a reloaded token. In-memory
delivery may continue. Reselect/reconnect must establish a new authorization
boundary before further mutable-index writes.

Immutable descriptions/payloads can be inserted independently under complete
fingerprinted keys; they cannot change the current index. Restoration joins
only through the winning index. Multiple tabs may fill missing final values
without replacing them with partials.

Restore available records/payloads before network recovery. Refresh metadata,
validate history, replace obsolete pending state, and resume owned demand.
Invalid/missing cursors repair index membership without marking missing
descriptions loaded. Keep cached content only where repaired history
validates it. Version the cache format; old stripped records are not complete
payloads.

## Implementation tracker

Each step includes tests and corresponding docs; no commit is implied.
The [landing plan](0017-conversation-persistence.spec.md) records twelve landed
implementation commits through `fc91f52c5` and proposes six more with
individual acceptance gates. Checked foundations below do not establish that
every acceptance regression has passed.

- [x] Investigate source/test seams and specify lifecycle, selection,
  creation, recovery, representation validation, and storage contracts.
- [x] **0. Contracts and serialized harness (this slice).** Public contracts
  in `src/core/persistence.ts` (references, descriptions, payloads,
  observation, selection/creation, storage) plus `createPersistenceHarness`
  in `test/suite/persistence-harness.ts`: the production Manager, Connection,
  and `BridgeClient` over a JSON-round-tripped link with held delivery,
  accounting (frames, requests, copied bytes, deferred computation), and
  client recreation from a cursor.
- [x] **1. Persisted vertical-slice correctness.** The record store reads the
  local baseline before a server query and authorizes conditionally on it:
  storage advanced since the read, or a confirmed history that is a matching
  prefix of storage, returns `conflict` without a write, while a genuine
  divergence repairs membership. Seals buffered before authorization replay in
  order after it; a seal for an already-persisted reference still writes its
  final description/payloads (`redundant`). The portable client validates every
  reply: `fetchEntries` accepts only the requested revision and persists only
  index matches, `fetchPayload` trusts the returned reference and caches a
  sealed value under the returned representation, and `payload()` returns the
  result together with its reference. `PersistenceAddressIndex` supplies the
  durable id for the baseline read. See
  [docs/core/persistence.md](../core/persistence.md).
- [x] **2a. Stable ids and successful publication (this slice).** Entry ids are
  reserved before the first public event (`SessionManager.reserveId`/
  `releaseId`, append-under-reserved-id) and carried on session events
  (`entryId` on message/tool events). Every append `AgentSession` makes
  publishes one `entry_appended` with its file `ord` — ordinary messages,
  custom messages and entries, bash, boundary drafts, model and thinking-level
  changes, session info, labels, compactions, and branch summaries.
  Publication drains serially in append order with per-listener isolation (a
  throwing observer is reported, not propagated). A batch or an interleaved
  public message event enqueues before draining, so a listener that appends a
  child cannot overtake an older record. Nested calls in an outer tool result
  get no history record. The bridge consumes the reserved ids so an
  ordinary-message publication is not added twice while provisional naming
  still stands (removed in step 5). Appends made outside `AgentSession`
  (SDK/TUI session setup) remain reconcile-discovered.
- [x] **2b-i. Healthy-store abandonment.** `AgentSession` tracks exposed,
  unclaimed reservations per run; a new run, a fallback assistant after a
  failed attempt, and normal run exit all abandon leftovers (release + one
  ordered `entries_abandoned` notification) before the next attempt is
  published. The bridge removes the provisional mapped to each abandoned
  reserved id plus anything parented into it, restores the leaf to a
  surviving ancestor, and retains the id so a late event cannot resurrect it.
- [x] **2b-ii. Verified reopening.** pi-core's `loadEntriesVerified` parses
  every complete nonblank record, validates the header, entry envelopes, unique
  ids, and references (including branch-summary `fromId` shape), preserves a
  final record without a newline, and repairs only a provably incomplete
  unterminated final fragment — a prefix parser distinguishes `{"id":` from
  `{"id": nope` — with an exact recovery copy plus revalidation. Repair and
  normalization re-read the file and refuse a concurrent change. A supported
  legacy migration is validated before the rewritten file is persisted. The
  bridge manager resumes with `verified: true`.
- [x] **2b-iii. Store failure.** `SessionManager` rolls a failed append back
  (index, ancestry, leaf, flush bookkeeping) and latches the first error
  read-only, refusing further appends and rewrites. `AgentSession` enters
  terminal failure once: it abandons exposed reservations, aborts the
  low-level run without awaiting it, resolves idle waiters, publishes one
  `source_failure`, and refuses all later processing/publication. The Manager
  invalidates pending entries and exposes `onSourceFailure`; the daemon
  detaches Connections and disposes through `disposeNonWriting` under the
  shared collection reservation, so a later open creates one fresh verified
  activation; a failed disposal keeps the ineligible reservation and refuses
  reuse. Both 2a and 2b precede cutover.
- [x] **3a. Content revisions and derivation.** Lifecycle-free. Canonical JSON,
  representation fingerprints (SHA-256, versioned, `ord`-excluded), cumulative
  prefix fingerprints, `deriveIndex` (ordered sealed references with revisions
  plus pending references), and `descriptionOf`/`layoutOf`/`payloadAt` over an
  Entry. All browser-safe and covered by the harness's `deriveIndex`.
- [x] **Host lifecycle publisher (step 3, host half).**
  `src/host/persistence-publisher.ts` owns the Activation's explicit
  lifecycle: sealed references with representation and cumulative prefix
  fingerprints computed once per entry, monotonic pending revisions, and
  coalesced transactions computed at drain time. A seal publishes final layout
  plus payload replacements/removals for keys delivered while pending;
  abandonment and source failure are terminal; `hold`/`release` defers
  computation rather than queueing computed frames. `fetchEntries`/
  `fetchPayload` are served from it, and the Manager reports the provisional
  `move` as `transition(fromId, toId)`. Client consumption is recorded in
  3b-ii; direct reserved-id publication replaces this translation at cutover.
- [x] **3b-i. Host fetch protocol.** `fetchEntries` (references + descriptions
  with revisions, no bodies) and `fetchPayload` (layout-aware `PayloadResult`)
  over the attached Manager, wired through `Connection` and `BridgeClient`, with
  `deriveEntrySnapshots`/`resolvePayload` in `src/host/persistence.ts` and a
  harness test through the serialized link. Watching, lifecycle, selection, and
  creation remain.
- [x] **3b-ii-a. Payload watch registry.** Browser-safe `createWatchRegistry`:
  one backing watch per `(entryId, key)` serves every owner, releasing one
  owner keeps the others, the last release cancels, a terminal result is
  delivered once and ends the watch, and a re-watch starts a fresh baseline.
  The harness binds it to `fetchPayload` over the serialized link (two owners
  share one RPC; a sealed available value is terminal).
- [x] **3b-ii-b. Portable persistence client.** `createPersistenceClient` over
  a `BridgeClient` implements `fetchSession`/`selectSession`/`createSession`/
  `resolveCreation`, and a `SessionHandle` that consumes host references and
  transactions, serves `fetchEntries`/`fetchPayload`, owns payload watches
  through the registry, and delivers snapshot/index/metadata observations.
  Selection is open/detach (cancellation and the receipt lifecycle remain);
  `BridgeClient.addPushListener` is the push-demux seam.
- [x] **3b-ii-c. Live watch/observe push.** Session-scoped reads, observation,
  and payload watches traverse production Connection/BridgeClient serialization.
  The portable client consumes explicit host references and transactions,
  independently of the stripped mirror. Selection/cancellation, creation
  receipts, and remaining lifecycle correctness gates are in the landing plan.
- [x] **Storage, memory half (step 4).**
  `createMemoryPersistenceStorage` implements the shared `PersistenceStorage`
  contract (compare-and-set head, never-reused token, contiguous append,
  explicit deletion tombstone), and `createSessionRecordStore` owns a
  session's persisted sealed index, final descriptions, and immutable
  payloads: authorize/bootstrap/repair, consecutive appends without another
  server query, suspension on conflict, and final-only payload persistence.
  The portable client persists seals and already-sealed descriptions and
  serves descriptions/payloads cache-first. The IndexedDB adapter is recorded
  below; remaining correctness gates are in the landing plan.
- [x] **4. Storage (browser half).** The IndexedDB adapter
  (`web/src/infra/persist/persistenceStorage.ts`) implements the same contract
  in one transaction per index mutation (head + references), opened eagerly so
  an unavailable/blocked database degrades explicitly. Covered against a real
  IndexedDB (`fake-indexeddb`, pinned dev dependency) with two connections,
  transaction abort, tombstones, immutable inserts, and the record store's
  authorize/seal/restore path. Cold-boot address resolution stays with the
  browser cutover. Remaining write-authorization, revision-validation, and
  public offline-restoration gates are tracked in the landing plan.
- [x] **Selection, cancellation, and reconnect.** `selectSession`/`cancelSelection`
  are operation-scoped and serialized with commitment: the host prepares the
  target while the current attachment stays live, commits on the
  address-bearing barrier carrying the operation id, and reports
  `before_commit`/`after_commit`/`stale`; a released target cancels the
  attempt, and a superseded `selectionId` is refused before an attached-session
  verb has any effect. The client suspends the previous handle (dropped
  observation and watches, retained demand re-acquired on a fresh baseline) and
  marks a lost outcome `unconfirmed` until `resolveSelection()`. A transport
  close marks the selection `disconnected`. See
  [docs/core/persistence.md](../core/persistence.md).
- [x] **Creation receipts.** `newSession` with an `operationId` reserves a
  receipt before creating any activation, joins equal repeat requests, fails
  conflicting input, returns the admitted `SessionRef` *without* attaching, and
  retains the receipt for the daemon lifetime; `resolveCreation` queries it
  (absent means unknown, never rejected). Unattached admitted runs arm idle GC,
  a failed handle read after admission stays admitted with a null handle, and
  the portable client asks the host instead of resending. See
  [docs/core/persistence.md](../core/persistence.md).
- [x] **Projection readiness and the read-only Document.** `src/viewmodel/projection.ts`
  declares the three requirement sets and reports loading/failed/ready;
  `historyRows` builds previews and labels from descriptions without bodies;
  `projectRecovery` derives the ADR 16 boundary from description facts (one
  shape logic, shared with the Document path via `recoverableTurnFromFacts`);
  and `buildSessionDocument` decodes references + descriptions + payloads into
  the read-only Document the existing ViewModel consumes, returning null with
  the missing ids rather than fabricating bodies. Descriptions now carry the
  entry's non-body `fields` (decode authority, round-trip tested per kind) and
  `SessionMetadata` names the `leafId`. See
  [docs/web/architecture.md](../web/architecture.md) and
  [docs/core/persistence.md](../core/persistence.md).
- [x] **Local restore and metadata hints.** `PersistenceStorage` carries the
  mutable metadata hint (memory + IndexedDB), and `restoreSession` builds a
  network-free cached handle whose `localView()` serves the persisted index,
  descriptions, and payloads for the projection layer. `cached` freshness is
  explicit and a server snapshot always supersedes the hint. See
  [docs/core/persistence.md](../core/persistence.md).
- [x] **Direct stable-id lifecycle publication.** `applyEvent` holds pending
  entries under their reserved id (`entryId` on every message/tool event) and
  seals in place at the `entry_appended` — one authoritative whole-entry
  replace carrying parent, timestamp, `ord`, and the final layout (extension
  reordering included); pending is `ord === undefined` everywhere (ViewModel,
  sync skeletons, pull subscriptions, cache) instead of the `pending:` prefix;
  `entries_abandoned` is handled purely (`abandonEntriesOps`, shared with
  source failure); the Manager's provisional-name/`move` translation and the
  publisher's `transition` are removed; the publisher consumes abandoned ids
  per id so a drain racing an abandonment can no longer drop it. The legacy
  provisional naming remains only as the fallback for events without a
  reserved id (retirement is the next step).
- [x] **Browser creation and durable submission state.** The selection queue
  gains a reservable position (`reserveSelection`): create-and-select reserves
  at initiation, so a navigation issued during admission runs behind the
  creation's selection; a pre-admission rejection or unknown outcome releases
  it. The Project-home flow records a durable submission (operation id, draft
  scope, submitted text) before anything can drop the tab; admission,
  selection, and draft consumption are separate outcomes — an admitted prompt
  never returns as unsent, a rejection restores its draft only where the
  revision still applies, and a lost outcome stays visibly unconfirmed until a
  receipt query resolves it without resending. See
  [docs/web/architecture.md](../web/architecture.md) and
  [docs/core/persistence.md](../core/persistence.md).
- [x] **Portable ownership, identity, and reconnect hardening.** Creation
  operation ids are globally unique across instances, tabs, and reloads (the
  daemon keys receipts for its whole lifetime, so an instance-local counter
  could collide and reject another client's prompt as conflicting input).
  Suspension retains per-owner watch demand: a release acquired before the
  suspension still drops its owner, resume re-acquires the remaining owners
  under a fresh boundary, and an entry sealed while coverage was suspended
  resolves directly to its final value — or to removal while the provisional-id
  translation still renames entries at seal. An unconfirmed selection clears
  only on server evidence, never a local guess: the barrier naming the attempt
  (sent before the reply, so it commits even when the reply is lost), or the
  new Connection-local `currentSelection` verb (attached session, owning
  operation, and attempts still preparing) via the now-async `resolveSelection`
  — a definitive host error is `failed`, not unknown. Selection ownership
  belongs to the persistence instance: releasing the selected handle promotes
  another live owner of the session — same attachment, same selection identity
  — and only the last owner detaches. Watch-registry and observation listener
  exceptions are isolated from the other owners' delivery.
- [x] **Browser reading cutover (step 14).** The web client reads
  conversation data through persistence: one conversation controller
  (`web/src/infra/state/conversation.ts`) per tab, re-bound to each
  connection's persistence client, is the only writer of conversation state
  into the store. Opening an address is `fetchSession` + atomic
  `selectSession`; adoption commits address/id/route and registers
  observation; republish decodes the read-only Document
  (`buildSessionDocument` with `allowMissingPayloads` — an unfetched body is
  null, the lazy convention the ViewModel renders from) behind rAF/1s
  coalescing. Demand mirrors the eager/lazy wire split: all descriptions in
  one cache-first batch, text/image/tool-call block bodies eager, thinking
  and tool-result/section bodies through the pull queue's field paths
  (`payloadKeyOfFieldPath`, moved to core) — a pending slot is a live watch,
  a sealed slot a one-shot cache-first read. Boot's local half paints from
  `restoreSession` + `localView` with zero requests; every attachment-bound
  verb carries the confirmed `selectionId` and refuses while unconfirmed; the
  ADR 09 candidate-mirror switch path and pipeline cache write-through are
  retired from the live path. `SessionMetadata` carries `inFlightTools`. See
  [docs/web/architecture.md](../web/architecture.md) and
  [docs/core/persistence.md](../core/persistence.md).
- [ ] **5. Lifecycle migration.** Preserve regression intent through public
  reads/observations; cover exact payloads, UI continuity, multiple consumers,
  delayed/stale delivery, history edits, abandonment, and creation outcomes.
  Retain meaningful lower-level protocol tests.
- [ ] **6. Daemon and web.** Adapt Manager/Connection, previews, streaming/GC,
  failed-activation disposal, and browser consumers. Move pull/cache/candidate
  ownership into persistence; replace prefix/timestamp/ord lifecycle inference
  and boolean creation results; implement projection description requirements
  and persist uncertain submissions. Verify real Daemon failure/reopen before
  browser cutover.
- [x] **7. Cutover.** Remove competing conversation owners/adapters; update
  exports, browser-smoke, glossary, permanent docs, and package instructions.
  Record automated/manual verification before marking Implemented.

Server and client cut over together, without permanent v1/v2 compatibility.
Exact TypeScript names, payload-key encoding, and envelopes are implementation
choices; changing behavioral contracts requires revisiting this ADR.

## Acceptance

Use the faux provider, production Manager/handlers, and a serialized in-memory
link plus real WebSocket/Daemon integration. No client-side test shortcut may
read `manager.document` to resolve payloads. Assert exact demanded values
without lazy-stripping normalization, coherent intermediate states, and
network/diff invocation counts. With large tool payloads, also record copied
bytes and hash work so deferred diffs do not hide equivalent per-event work.

Mandatory regressions:

1. **Store failure/reopen:** inject failure after candidate insertion, both
   initial creation and later/partial append. Assert rollback in entry/index/
   branch reads and prior leaf restoration, no seal/fallback writes, terminal
   detachment, and refusal of append/reconcile. Through a real Daemon, verify
   reservation-safe cleanup, fresh Manager on explicit reopen, reported repair,
   exact retained history, and a successful new append. Refuse corrupt header,
   malformed complete lines, failed repair, and cleanup/open races; recover a
   complete failed-write record only through verification.
2. **Final layout:** extensions remove/replace/reorder watched thinking/tool
   blocks at `message_end`; assert atomic layout, final replacements/removals,
   stale-delta rejection, and exact stored values.
3. **Independent storage:** restore 100 references with 10 descriptions;
   acknowledge 100, fetch missing descriptions on demand, and reuse cached
   final payloads without network reads. Failed writes never advance a cursor.
4. **Watch ownership:** two consumers share fetch/watch; first release retains
   delivery, last cancels, reacquisition establishes a fresh baseline despite
   cached partials, and one-shot fetch creates no watch.
5. **Observation:** seal between fetch resolution and registration appears in
   the initial snapshot without missing or reordering subsequent updates.
6. **Snapshot ownership:** mutate upstream nested arguments/results after
   retaining published snapshots/baselines; old values stay unchanged and
   the next delivery exactly matches the new value.
7. **Selection:** fetch B while A remains live; failed selection preserves A.
   Successful switch suspends retained A demand without a second attachment.
   Reselect after A seals for fresh finals, no old deltas; handles release
   independently and last-owner release detaches.
8. **History validation:** unchanged reopen preserves fingerprints/cache use;
   content/description edits under unchanged session/id/count invalidate only
   affected representations. Include schema-version changes.
9. **Delayed diff:** hold computation across start/update/seal; deliver one
   coherent final transaction even without prior pending delivery. Count
   computations and reject queued partials after final delivery.
10. **Reference rules:** reopen actual `branchWithSummary` →
    `createBranchedSession` output with omitted `fromId`; allow self/ancestor
    compactions and label rechaining, reject absent parents and missing/
    off-path compaction boundaries.
11. **Selection cancellation:** release B before/after swap and before barrier
    delivery; assert the specified promise/selection outcomes, no B publication,
    no automatic A restoration, idempotence, rejection of late barriers, and
    disconnect before acknowledgement.
12. **Shared database:** two persistence instances/connections delay an old
    append/replacement/creation while another repairs/truncates/deletes/
    recreates. Old writes conflict without changing winning index/cursor or
    retrying with a fresh token; independent immutable inserts remain valid.
    Include live seals received before bootstrap storage completes and during
    another tab's repair: consecutive writes advance their own baseline
    without per-seal queries; conflicts suspend index writes until validation.
    Run against shared-memory and IndexedDB adapters.
13. **Healthy-store failure:** A starts then fails before append; fallback B
    seals once, A abandons with terminal watches, no durable A data, valid
    ancestry, no resurrection, and a clean later run. Repeat with delayed
    computation and throwing cleanup listeners.
14. **Creation:** admit through the real Daemon, cancel selection/drop transport
    around commitment/barrier; run continues, receipt/handle remains retrievable,
    and only the original draft revision is consumed. Lost admission replies
    survive reload as uncertainty resolved without resend/duplicates. Equal
    operation requests join, conflicting input fails, and old-lifetime receipt
    absence after restart remains unknown.
15. **Authoritative publication:** an early observer throws after E appends;
    later subscribers still receive E once and the store remains healthy.
    Reentrant append of child F delivers E before F to every subscriber;
    no exception prevents bridge delivery or changes successful append state.
16. **Projection readiness:** withhold tail-run, off-path user, and label
    descriptions independently. Assert loading/error state without invented
    empty entries, absent labels, or healthy recovery; actions arm only with
    complete current inputs. History previews use descriptions without body
    fetches, and loaded projections preserve existing behavior.

Migrate `save-entry`, bootstrap/mirror, streaming-edge/property/integration-gap,
navigation/recovery/git-stamp/anchor, initial-sync/roundtrip/Connection,
cache-policy/store, and web pipeline/boot/candidate/pull/store/ViewModel tests.
Replace spelling/`move` assertions with explicit lifecycle assertions while
preserving their original behavioral intent. Include pull-before-update,
pull-around-seal, reconnect-during-tool, stale replies, two clients with
different demand, and cache-write failures.

Run targeted tests during implementation, the bridge suite at cutover,
repo-root `npm run check` after code changes, and `./test.sh` for final
cross-package verification. Refresh outputs for browser-smoke when needed,
following build authorization rules. IndexedDB needs actual adapter coverage;
choose a pinned test implementation or browser runner (none is currently
declared). Memory-only tests cannot establish browser transaction correctness.

Evaluate expanded cards through seal, focus/send/viewport/unread/completion
behavior, background completion, branch peeking, abort/recovery, offline reload,
and reconnect after server advancement with faux data. Record untested manual
cases. Completion requires one application data owner, working stable ids/
seals through the actual daemon, passing migrated tests, and locally reusable
final payloads.

## Related documents

Adopt the log/state/transient separation from [ADR 08](0008-object-kernel.md)
without its object router. Update [architecture](../architecture.md),
[data model](../core/data-model.md), [protocol](../core/protocol.md), and
[sync](../core/sync.md) as behavior lands; until then this Proposed ADR is
the plan. Planning verification was source/document inspection only.
