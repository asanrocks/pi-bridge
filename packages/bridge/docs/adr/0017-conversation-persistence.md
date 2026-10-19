# ADR 17: Conversation Persistence and Explicit Seal

**Status:** Proposed. This document is the design and implementation plan.
It does not describe shipped behavior. The execution checklist below is the
tracker for this work.

## Outcome and scope

Replace DocumentMirror as the application's conversation-data boundary with
a browser-safe persistence implementation used by both headless tests and
the web client. It owns fetching, observation, synchronization, local storage,
and reconnect. Pending entries and seal remain public domain concepts.

The first complete slice is:

```text
fetch a session
  -> observe pending entries and requested payloads
  -> receive an authoritative seal under the same entry id
  -> persist sealed records and complete payloads
  -> recreate the client and retrieve those values locally
```

Exercise this slice with controlled delayed delivery as well as immediate
delivery. Let an entry start, update, and seal while subscriber computation
is held, then deliver the final coherent result without requiring replay of
every intermediate value.

This batch includes stable entry ids in pi-core, the conversation protocol,
server and browser wiring, and migration of existing lifecycle tests. It
preserves conversation behavior, including branching, labels, git stamps,
steering, recovery, cancellation, and cache-first rendering.

It does not expand into a general object framework, multiple simultaneous
server attachments, repository-file persistence, server/instance registry
synchronization, or moving the model catalogue into a new metadata system.
Existing session metadata still travels with the conversation. Project
session listings retain their existing pagination and broadcasts.

Client frequency hints and configurable diff throttling follow this batch.
This implementation must separate current-value updates from subscriber
diff computation so that adding cadence does not require another lifecycle
rewrite.

## Findings from the current implementation

- `coding-agent/src/core/session-manager.ts`: `appendMessage` allocates the
  entry id at append time. Parent and file position are determined by actual
  append order. Setup entries may remain in memory until a conversation
  causes the file to be created. `_appendEntry` changes `fileEntries`,
  `byId`, and the leaf before `_persist` runs, so a thrown persistence
  operation currently leaves an apparent history record behind.
- `coding-agent/src/core/agent-session.ts`: extension `message_end` handlers
  run first and can replace content or usage. Public `message_end` listeners
  run before the ordinary message is appended. Direct custom-message and
  bash paths have different append/notification sequences.
- `agent/src/agent.ts`: `handleRunFailure` can respond to an awaited listener
  failure by emitting another assistant message, including `message_end`.
  Store failure therefore needs a guard against fallback finalization.
- The daemon's `reserveActivation` ordinarily reuses an existing manager.
  The permissive `loadEntriesFromFile` skips malformed records and adds a
  newline after an incomplete fragment. Neither is a verified recovery path.
- `agent/src/agent-loop.ts`: assistant start/update/final events can carry
  different message objects. Top-level tool execution starts before its
  result message exists; parallel tool completion order and result append
  order differ.
- `src/core/document.ts` and `sync.ts`: provisional names, role/ordinal
  matching, seal moves, and mid-turn pairing compensate for unavailable
  durable ids. Initial sync can discover entries not yet in the live map.
- `src/host/manager.ts`: navigation, recovery, timing, reconcile, and event
  publication share the Document. `daemon.ts` also reads it for previews,
  streaming flags, and collection decisions.
- `test/suite/harness.ts`: `createMirrorHarness` applies raw Manager patches,
  bypassing Connection filtering and serialization.
  `normalizeForComparison` strips lazy values, so equality alone does not
  prove payload correctness.
- `web/src/infra/net/connectionPipeline.ts`: the browser interprets seal
  `move` operations to migrate expansion and focus. Boot, candidate
  promotion, pulls, and database writes are spread across browser modules.
- `src/viewmodel/index.ts`, web UI state, unread counting, and send/viewport
  anchors infer pending or sealed state from id prefixes, timestamps, or
  `ord`. Stable ids require explicit lifecycle checks at these sites.

## Design decisions

### Public boundary

Expose three fetch operations, explicit payload watches, and session
observation and release:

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

These are semantic signatures; finalize their TypeScript forms in the first
step. The first fetch resolves available local or server data; observation
reports subsequent changes and seals. A session view states whether its
metadata is cached, current, or disconnected. Offline metadata is a hint,
never permission to execute a command.

On registration, `observe` delivers the current coherent local session
snapshot before subsequent notifications. Capturing that snapshot and
registering for later changes form one ordered operation with no gap.
If a seal is ingested between `fetchSession` resolving and `observe` being
called, the initial observation includes its sealed state. Consumers do
not have to reconstruct missed transitions from the earlier fetch result.
An unselected handle reports only its known cached state and freshness;
registration does not imply that it has caught up with the server.

Session observations also expose terminal abandonment of previously observed
pending entries. Abandonment removes the entry from current membership; it
does not add a sealed history record. It is specified separately from seal
and payload-key removal below.

The URL continues to use `(projectId, stem)`. The daemon resolves that address
to a `SessionRef`; durable `sessionId` scopes stored records and subsequent
entry/payload requests. Do not introduce a competing session-id routing
registry to make a bare `fetchSession(id)` signature work.

For this batch, fetch the complete lightweight entry index for the selected
session, with cursor-based suffix synchronization on reconnect. Each index
reference contains:

- `id`, `parentId`, entry `kind`, and message `role` when applicable;
- explicit pending/sealed state and a revision for pending updates;
- the authoritative entry timestamp and file position `ord` when sealed;
  pending timestamps and parents may be provisional, and pending references
  never carry `ord`;
- for sealed references, the entry's final representation fingerprint and
  cumulative index-prefix fingerprint defined under local storage.

These fields permit ancestry traversal and classification without fetching
entry descriptions. File order is distinct from branch order. Leaf selection
belongs to session metadata, not to the index cursor. Descriptions supply
content layout, tool linkage, label values, summaries, usage, and other
kind-specific fields; payloads supply separately requested content. A feature
that needs descriptions for off-path entries, such as history previews or
label resolution, requests those descriptions explicitly in batches.

The reconnect cursor acknowledges only the contiguous **persisted sealed
index prefix**. Description and payload availability are independent. With
100 stored references and only the last 10 descriptions loaded, the cursor
acknowledges 100 references; fetching any of the other 90 descriptions still
uses `fetchEntries`. Advancing the cursor never asserts that those
descriptions or payloads exist locally. Do not add partial-index pagination
or virtual scrolling in this refactor.

Use explicit `pending` and `sealed` states. Entry snapshots use structural
sharing and are never mutated after publication. Pending entries produce
new snapshots; sealed domain values never change. Loading an immutable
payload changes its availability in the client cache, not the sealed entry.
Published snapshots and subscriber diff baselines must not retain mutable
upstream objects, including nested tool arguments and partial result values.
Later provider or tool mutations cannot change an earlier snapshot or the
baseline used to compute the next delivery. Enforce this ownership boundary
without moving wire diff computation back into per-event updates.

Distinguish unavailable, loading, available, failed, and removed payload
results; empty strings, empty arrays, and JSON null are valid loaded values.
Removed means the authoritative content layout no longer contains that key.
It is distinct from a payload that exists but has not been fetched.

### Session handles and the selected attachment

Persistence owns at most one selected live session per connection. A session
handle owns local reads, listeners, and payload demand; it does not own or
implicitly select a server attachment. `fetchSession`, `observe`,
`fetchEntries`, and `fetchPayload` do not change selection. Reads for an
unselected session are session-scoped one-shot queries or local reads, never
an implicit detach/attach. Their results can update that session's local
cache without claiming live coverage.

Only `selectSession` changes the attachment. Selecting B prepares its
activation, verifies its history when opening from disk, and establishes its
initial snapshot/watch boundary while A remains selected and live. The
server must finish fallible preparation before detaching A. Commit the
selection on the server at the atomic attachment swap and emit B's
address-bearing initial-sync barrier with that selection operation's id.
On receipt, client selection, session freshness, and watch routing change
in one observable transaction, unless the operation was cancelled locally.
There is never a period with two active attachments on that connection.

A preparation failure before server commitment rejects selection of B and
preserves A's attachment and watches. A transport or source failure after
commitment is a failure of B, not an implicit switch back to A. Serialize
selection attempts; queued attempts start after the preceding attempt has
committed, failed, or completed cancellation reconciliation.

#### Creation, first-prompt admission, and selection

`createSession` returns an operation immediately, identified independently of
any attachment. Its admission result is one of:

- **admitted:** the server accepted the first prompt; provide its `SessionRef`
  and a usable, initially unselected session handle;
- **rejected:** the server confirms no first prompt was admitted; report the
  reason and dispose any empty activation;
- **unknown:** transport or daemon loss prevents confirmation; do not
  interpret this as rejection.

The admission boundary is pi-core's successful first-prompt admission, not
the first entry seal, selection barrier, or completion of the run. Later
execution or source failure does not retract admission. Publish and retain
the admitted receipt before attempting selection. A receipt is sufficient
to fetch the session handle even if it is never selected or was released.

The Project-home flow coordinates creation and selection, but reports them
separately: an admission promise and, when requested, an independently
settling selection promise. Once admitted, selection delegates to
`selectSession` with that handle. The existing `newSession` route must stop
performing a hidden attach; a convenience verb may coordinate these steps
only with the same two explicit outcomes.

A create-and-select operation occupies one position in the selection queue
from initiation, waiting for admission before it can prepare selection.
A remains selected while admission is pending. Pre-admission rejection
releases that position and preserves A. Ordinary creation without selection
does not enter the selection queue or change any attachment.

Cancelling the view/selection intent while admission is pending cancels only
its queued selection; it does not promise cancellation of a request already
sent to the server. Continue tracking or resolving admission independently.
After admission, cancellation, handle release, selection failure, or socket
loss never disposes the new activation merely because no view attached.
The daemon owns the admitted run under the existing streaming/idle-GC
rules. Selection cancellation before commitment preserves A; after
commitment it detaches the new session, leaves A stale, and selects nothing,
as specified below. No automatic restoration or resubmission occurs.

Give each creation request a client operation id bound to its original
project, prompt, attachments, and options. The daemon reserves this id before
creating the activation and retains its admission receipt for its lifetime.
Concurrent/repeated requests with the same id and input join the same
operation; conflicting input is rejected. `resolveCreation` queries this
receipt without creating or prompting anything. A lost connection must not
discard the server operation or its receipt.

This is daemon-lifetime deduplication, not durable exactly-once submission.
Receipts include the daemon lifetime they belong to; after restart, a missing
receipt for the old lifetime is unknown. Do not automatically create a new
operation to replace an unknown one. The user can inspect existing sessions
and explicitly decide whether to submit again.

The composer records the operation id and original draft scope before
sending, independently of the route or selected-session draft slot. Handle
its outcomes as follows:

| Admission outcome | Composer behavior |
| --- | --- |
| Admitted | Mark that submission consumed and clear only its original draft revision, even if selection fails or is cancelled. Preserve newer edits. Offer opening the returned session instead of sending the first prompt again. |
| Rejected | Restore the saved draft only if that scope/revision is still applicable; a user retry starts a new operation. |
| Unknown | Preserve a recoverable draft/submission record marked unconfirmed. Reconnect queries `resolveCreation`; it does not resend the prompt. Keep explicit resend gated on resolving or acknowledging uncertainty. |

An unknown submission marker must survive browser reload through the draft
adapter; preserve existing limitations for recovering image attachments
rather than silently claiming they were stored. Uncertainty remains visible
even if the original request body cannot be recovered. Selection errors must
not be collapsed into the old boolean `newSession` failure path, which
restores an already admitted prompt as an ordinary unsent draft.

#### Target release during selection

Releasing the last live handle for a pending target cancels that selection.
Retain a tombstone for its operation id, so an arriving initial-sync frame
can reconcile server state but cannot publish the released target as the
client's selected session or start its watches. Releasing one of several
target handles does not cancel selection.

Cancellation and commitment are serialized by the server for each
connection. Cancellation before the attachment swap prevents commitment and
preserves A and its watches. If B has already committed, cancellation
detaches B and leaves no selected session; A remains cached and stale with
suspended demand. Never automatically restore A. A later explicit selection
of A establishes a new boundary.

The cancellation request identifies the selection operation, and the
acknowledgement states whether it prevented commitment or detached an
already committed target. It is idempotent and cannot detach a newer
selection. A cancelled operation's arriving barrier is consumed as control
evidence: mark A stale if the barrier proves B committed, discard B's
application delivery, and complete the detach reconciliation.

The `selectSession(B)` promise rejects with a distinct cancellation outcome
after acknowledgement: either previous selection preserved or no selection
after detachment. It never resolves successfully for a released target.
While the outcome is unknown, expose unconfirmed selection freshness and
disable attachment-bound mutations. If transport drops before the outcome
is confirmed, reject cancellation with an unconfirmed outcome, clear local
selection, and mark A stale. Socket closure releases the server attachment;
reconnect does not automatically select A or B for this cancelled attempt.
Allow later selections only after cancellation is reconciled or the old
transport has been closed and replaced.

On successful selection of B, A's handles retain readable cached snapshots
marked stale. Their live payload demands become **suspended**, not released
or terminally failed: stop A's server watches, discard queued live delivery
for its old attachment generation, and retain local ownership. Cached
immutable payloads remain usable. A watch acquired on an unselected session
is also suspended; it cannot establish a second attachment. Expose suspension
as freshness state so a consumer cannot mistake an old partial for current
streaming data.

Selecting A again obtains its current index, pending state, and metadata
before resuming demands under a fresh attachment generation. Never replay
stale queued deltas from its previous selection. If a watched entry sealed
while deselected, resolve the retained demand against its final layout and
deliver the terminal value or removal; do not recreate its pending phase.
Unreleased handles retain local demand, not activation liveness on the server.

Selection is owned by the persistence instance and identifies a session,
not one particular handle. Releasing one of several handles for the selected
session leaves the other handles and selection intact. Releasing the last
handle for that session, or calling `selectSession(null)`, detaches without
cancelling the pi run. Transport disconnect suspends live demand; reconnect
restores only the selected session. Terminal source failure, such as failed
storage, ends the old demands instead of automatically retrying the run.

### Payload demand and release

`fetchPayload` is a one-shot read of a value at a stated revision. It never
establishes a watch, including when it returns an already available partial
value. A caller that needs subsequent changes uses `watchPayload`; session
observation alone does not create payload demand.

Each watch acquisition owns an independently releasable local demand.
Persistence shares one server watch for consumers of the same
`(sessionId, entryId, key)` in the current attachment. Two consumers share
initial fetch work and subsequent streaming. Releasing one retains delivery
to the other. Releasing the last cancels the server watch and its pending
delivery work; late frames for the released watch are rejected by its
generation. Release is idempotent.

Acquiring a live watch establishes a fresh server snapshot/update boundary
even if a partial value is already cached. Cached partial data may be shown
as stale while that boundary is established, but is not proof of current
coverage. Reconnect reestablishes only watches with remaining local owners.
Watching a sealed payload is a one-shot local-or-server read followed by its
terminal result; no live server watch remains.

`observe(session)` reports index, metadata, availability, and seal changes;
its unsubscribe removes that listener only. `release(session)` terminates
that session handle and releases every payload demand owned through it.
Releasing one session handle must not cancel another handle's demand.
None of these releases cancels the pi run.

Payload-watch listeners receive an initial result and ordered subsequent
results, including freshness/suspension changes, then at most one terminal
seal, payload-key removal, entry-abandonment, or source-failure outcome.
Explicitly released listeners receive no further callbacks.

### Stable ids and authoritative seal

Pi-core allocates the eventual entry id before the first entry-bearing public
event and appends the final record under exactly that id. Carry this id as
session-event metadata rather than adding persistence fields to provider
messages.

Reservation does not append an entry, advance the durable leaf, allocate an
`ord`, or fix a parent. Actual append order remains authoritative. Collision
checks must include outstanding reservations as well as appended entries.
Release reservations on seal or explicit abandonment; unexposed reservations
may be released without publishing an entry transition. Session replacement
and run cleanup must account for exposed reservations rather than silently
dropping them.

Ordinary user, system, assistant, and custom messages need consistent
allocation. Top-level tool results reserve at execution start and reuse the
id through execution updates and result-message persistence. Nested tool
calls that are recorded inside an outer result must not acquire fictional
standalone history entries.

Do not use message object identity alone to correlate assistant events:
the agent loop copies partial messages. Do not match by content or reuse a
singleton id across attempts.

Preserve extension interception and public message-event ordering. After a
successful append, publish an authoritative record notification; extending
the existing `entry_appended` event to ordinary messages is the preferred
starting point. The bridge interprets the notification as a seal when it
already holds that id pending, or a sealed insertion otherwise. Direct
custom, bash, and extension append paths must deliver each record once.

Seal is independent of turn completion. A completed assistant entry may be
sealed while tools and later assistant messages keep the run active.
Aggregate status and recovery still update at their existing boundaries.

Seal atomically publishes final entry metadata, the final content layout,
the complete set of valid final payload keys, and authoritative replacement
values for subscribed keys that still exist. The layout includes block
order, block types, and tool-call linkage needed to interpret those keys.
The key set and layout require no unrequested payload bodies. A client that
missed the pending phase receives the sealed record directly.

Final content is a replacement, not necessarily an extension of streamed
content. Every pending payload belongs to a content revision; seal
invalidates that revision and establishes the immutable final layout. Drop
pending values and queued deltas that are not explicitly replaced with
authoritative final values. Never reinterpret a cached partial value as
final merely because its positional key still exists.

For each active payload watch, seal delivers its terminal final value or an
explicit removed result in the same observable transaction as the new
layout. Keys based on block positions describe positions, not stable block
identity: when extensions reorder blocks, the final value at a retained key
is a replacement. Do not infer block correspondence from matching indices.
All watches on the pending revision end at seal. A later read uses the final
layout and revision.

For example, if streamed block 0 is thinking and an extension replaces the
message with one text block, seal removes the former thinking key, terminates
its watch, and publishes the text layout. The client neither displays the
old thinking as final nor writes it to the immutable payload store.

The entry id remains stable, preserving UI state keyed to the entry.
Block-specific UI state must be reconciled with the final layout; stable
entry ids do not promise continuity for blocks an extension removed or
replaced.

Successful append is the SessionManager authority boundary, not a new fsync
guarantee. An allocated id alone is never evidence of commitment.
Cancellation and errors finalize whatever pi records; process death can
leave an unfinished history that existing recovery logic must still handle.

### Abandoned pending entries with a healthy store

Every published pending id has one authoritative terminal outcome: seal under
that id, or explicit abandonment. Abandonment means no successful append
exists for that pending item. It is not a sealed error entry, does not have
an `ord`, and never enters the durable index, description, or payload stores.
User cancellation that pi successfully records still seals its aborted entry.

Track exposed reservations and successful appends per run in AgentSession.
Add an explicit low-level run-failure boundary before
`Agent.handleRunFailure` emits its synthetic assistant. At that boundary,
abandon all exposed, unappended entries from the failed execution, invalidate
their revisions, and release their reservations. Identify the ids in an
ordered session notification before publishing the fallback message.
Do not infer fallback identity from message content or overwrite the previous
assistant id.

AgentSession must also sweep remaining exposed, unappended reservations at
run exit, including fallback failure and direct continuation outside the
normal prompt wrapper. Abandonment bookkeeping runs before fallible public
notification; another throwing listener cannot leave ownership registered
forever. Repeated cleanup or notification is idempotent. An already appended
id remains sealed even if a later listener fails; never abandon successful
history or issue a second seal for it.

The host applies abandonment atomically: remove the named pending members
and dependent unappended live items, discard their partial payloads and
queued delivery, and restore a valid live leaf/ancestry from remaining
pending and sealed records. Emit terminal entry-abandonment outcomes to
their active watches. A read using the abandoned reference reports that
terminal outcome, not an unloaded payload that will be retried forever.
Keep terminal-id/revision rejection state for the run/attachment lifetime
so delayed updates, pulls, and diffs cannot resurrect abandoned content.

A subscriber that observed A sees A's abandonment and then fallback B as a
separate pending/sealed entry. If subscriber computation was held across
both outcomes, it may receive only B's final insertion and any required
terminal outcomes for its outstanding demand; it must never receive a
phantom pending A after cleanup. Pending-only tombstones are not persisted
as conversation history.

Store failure remains a stronger terminal source condition: the existing
failure guard suppresses fallback persistence entirely. Ordinary execution
or listener failure with a healthy store instead permits the synthetic
error entry to append and seal under its own id after abandonment cleanup.

Test throwing after assistant A starts but before it appends, while allowing
fallback error B to persist. Verify that A is abandoned, its watches terminate
and delayed updates are rejected, B seals once, and no A payload is stored.
Run this with immediate and delayed subscriber computation, and verify that
a later successful run leaves no unresolved reservation from A.

### Failed append

Choose in-memory rollback followed by a failed, read-only SessionManager
when a persistence operation throws. A filesystem write may have partially
succeeded, so rollback alone cannot establish agreement with disk.

On failure, remove the candidate from in-memory history and its index,
restore the leaf and other bookkeeping changed by that append operation,
and release its reservation. This includes an append helper that changes
the leaf before calling `_appendEntry`. Emit no successful record or seal
notification. Do not roll back earlier successful entries.

Mark the manager failed before propagating the error. Reject further
appends and authoritative reconciliation/sync from that manager. Existing
sealed client data remains readable but stale; live observations receive a
terminal source failure, and pending items are invalidated as uncommitted
rather than remaining active indefinitely. Signal the attachment failure
explicitly so commands and consumers do not mistake it for ordinary
streaming or a sealed error message.

#### Run termination and non-writing disposal

SessionManager latches the first store error. AgentSession observes it and
enters a terminal store-failure state before another callback can append.
It aborts the low-level agent, clears queued continuation intent, and emits
one source-failure notification. It does not await its own run from inside
the failing listener.

If `Agent.handleRunFailure` subsequently emits a synthetic assistant
`message_start`/`message_end`, AgentSession's terminal guard consumes those
events without reservation, extension interception, persistence, public
entry publication, or reconciliation. Other in-flight tool and message
callbacks are guarded the same way. SessionManager also rejects direct
extension append attempts before mutation or I/O. No second session-file
write may occur through the failed store after the first store failure.

AgentSession's failed-run finalization skips auto-retry, continuation,
before-settle and write-capable shutdown callbacks, and queued custom/bash
flushes. It resolves idle waiters and reports the latched store error to the
initiating operation. The low-level Agent may finish its internal failure
path, but its synthetic messages are never authoritative session history.

The bridge Manager owns a separate non-writing failure-disposal path. It
waits for run settlement outside the event listener, removes subscriptions,
and releases runtime resources without calling ordinary abort-and-finalize
or transcript flush paths. All failure handling is idempotent, including
simultaneous command, event, and daemon cleanup paths.

#### Registry eligibility and verified reopening

On source failure, the daemon synchronously marks the activation ineligible
for reuse, cancels idle GC, and makes pending opens recognize its failure
reservation. Send terminal failure to affected Connections and detach their
Manager handles, subscriptions, and activation mappings. The client keeps
the failed view readable but unselected. Broadcast its removal from the
active registry without manufacturing a successful settle.

Keep the Project/stem reservation and session-id ownership until non-writing
disposal has completed, so an opener cannot race the old runtime. An explicit
open arriving during cleanup joins that cleanup promise rather than
receiving the failed Manager. After successful cleanup, remove its registry
indexes and allow one fresh verified activation; concurrent opens share that
creation. If cleanup fails, retain an ineligible address reservation and
return a recovery error; never fall back to the failed Manager. Do not
automatically reopen or retry the failed prompt.

Use a verified loader for bridge activation creation and dormant conversation
reads, before invoking any permissive loader or migration that could change
the evidence. Preserve the existing permissive API for its other consumers;
it is not the implementation of verification. Verified reopening applies
this policy:

- Parse every nonblank record and validate the session header, supported
  entry envelopes, unique ids, and the field-specific reference rules below.
  Apply supported legacy migrations only after syntax has been checked, then
  validate their result. Never silently skip a malformed complete line.
- Preserve every complete valid record, including a valid final record
  without a newline. Normalize that final delimiter before allowing appends.
  A complete record from the failed write can become authoritative only
  through this verified reopen.
- **Repair only an incomplete, unterminated final JSON fragment** after an
  otherwise verified prefix with a valid header. Save an exact, uniquely
  named recovery copy of the original bytes outside `.jsonl` discovery,
  then truncate to the last complete-record boundary. Recheck and verify the
  resulting file before constructing a Manager. Report the repair and
  discarded byte count in the open result.
- If the header is missing/invalid, a newline-terminated line is malformed,
  a complete record is structurally invalid, or corruption occurs before
  the final fragment, refuse opening without modifying the file. Also
  refuse if the recovery copy, truncation, delimiter normalization, or
  revalidation fails. Detect changes to the file during verification and
  refuse that attempt rather than repairing a moving target.

Repair is therefore limited and observable; general quarantine or automatic
reconstruction of corrupt history is outside this batch. An invalid file
left by failed initial creation is refused, never replaced by an empty new
session at the same address. Intentional deferred initial creation and
in-memory mode still count as successful appends when no write throws.

#### Field-specific reference validation

Validate references according to their purpose, not as a universal foreign-key
constraint:

| Field | Rule |
| --- | --- |
| Entry `parentId` | Null or the id of an earlier entry in this file. Multiple null roots are valid after branching to the beginning. Reject self-parenting, forward parents, absent parents, and cycles. |
| Compaction `firstKeptEntryId` | The compaction entry's own id, meaning only its checkpoint plus subsequent entries are retained, or an earlier ancestor on its parent path. Reject an absent, forward, or unrelated-branch boundary. |
| Branch-summary `fromId` | A nonempty historical identifier or pi's `root` sentinel. It may name an abandoned entry omitted by branch export. Preserve it without requiring a local target or treating it as ancestry. |
| Header `parentSession` | Optional provenance path; do not require that the source file still exists or open it during validation. |
| Label `targetId` | An earlier entry in this file; it need not be on the label entry's ancestor path. |
| Context-edit `targetId` | An earlier editable entry on the context-edit entry's parent path, consistent with pi's append-time context-edit rules. |
| Tool-call ids and extension/custom payload fields | Validate their declared shapes, not general entry referential integrity. Tool-call ids are a separate namespace; interrupted tool work and opaque extension provenance are not missing ancestry. |

Missing historical targets are not loader corruption. A UI action that needs
an omitted target reports it unavailable. Conversely, valid historical
references cannot excuse a broken parent chain or unusable compaction
boundary. Extend this table explicitly when a new entry type introduces
references.

Verified-loader tests must include a file produced by `branchWithSummary`
followed by `createBranchedSession`, with an omitted `fromId` target; a
compaction retaining itself; and a compaction retaining an earlier ancestor,
including pi's label-rechaining export case. Also assert refusal for broken
ancestry and absent or off-path compaction boundaries.

A successful reopen computes fresh history fingerprints, invalidates old
attachment generations, and restores any recoverable-turn indication from
verified records. The user can then issue a new command. Pending content
lost from an incomplete tail is not promoted or silently replayed.

Test an injected write failure after reservation and candidate insertion.
The candidate must be absent from `getEntry`, `getEntries`, and the branch;
the prior leaf must be restored; no seal may appear; and attempted
reconciliation or a second append must fail until authoritative reopen.
Cover initial-file creation and a later append to an existing file, including
partial-write failure. This is a required pi-core change, not an assumption
about today's `_appendEntry`.

Also run the complete path through a real faux-provider run and Daemon:
fail one append with an incomplete final write, receive terminal source
failure, wait through failure cleanup, explicitly reopen the same address,
observe reported repair and verified history, and successfully append again.
Assert that the factory creates a fresh Manager, fallback error handling
causes no further writes, and no failed record was sealed by reconciliation.

### Synchronization ownership

Place the portable implementation and wire-safe contracts under `src/core/`
with injected transport and storage interfaces. Node adapters belong under
`src/host/`; IndexedDB and WebSocket adapters remain browser infrastructure.
Export browser-safe APIs and exercise them in the browser-smoke entry.

The host owns authoritative pending values, sealed entries, and session
metadata. Pi events update those values immediately. Subscriber delivery
computes differences against the values that subscriber actually received.
Retain the latest partial tool arguments without computing a wire diff for
every incoming partial; diff computation belongs to synchronization.

The client owns loaded records, payload availability, in-flight request
deduplication, durable writes, and observation. Its database is a derived
cache. The same portable client implementation runs in Vitest and the web
application; there is no second browser-only persistence coordinator.

Define a conversation read/watch protocol for session index and metadata,
batched entry fetches, payload fetch/watch, pending updates, and seal.
Keep the existing WebSocket and typed RPC envelope where useful.
Conversation query replies may return fetched data; mutation commands remain
commands whose effects are observed through synchronization.

Opening or reconnecting establishes the snapshot/subscription boundary before
later updates can be applied. Scope deliveries and requests to the resolved
session and attachment generation. A pending payload watch must capture its
initial value and establish the subsequent update baseline without a gap.
When reads deliver newer values, advance that subscriber's baseline so a
later append cannot duplicate content.

Preserve these ordering guarantees:

- Referenced entries and parents are available when the ViewModel traverses
  them. An unloaded value is distinguishable from a missing entry.
- Each delivered transition is atomic, including final metadata and seal.
- Seal replaces payload layout and invalidates removed keys and every
  pending content revision before any observer sees the sealed entry.
- Sealed values reject late pending updates; repeated terminal delivery is
  idempotent.
- Every exposed pending id seals or is explicitly abandoned; abandonment
  cannot create durable data, leave a dangling leaf, or permit resurrection.
- An append failure terminates the source; reconciliation cannot silently
  promote its rolled-back candidate or manufacture a successful seal.
- Completion/error state reaches the application without waiting for a
  browser animation frame or background-tab timer.
- Commands such as abort and queue clearing retain their effects-before-reply
  guarantees.
- Old attachment replies cannot write into the new active session.

Stable ids remove the need for provisional-to-durable matching, but do not
justify deleting ancestor guards until their original regressions pass.
Keep file reconciliation for silent entries and history verification; give
it no second, heuristic seal-matching responsibility.

Document may remain a plain metadata container, and existing pure functions
may consume a derived session snapshot during migration. Such a snapshot is
an output of persistence, not a second writable mirror or application data
owner. Generic patch utilities and CompactCodec may remain where they still
serve the chosen protocol; their removal is not a goal.

### Local storage

Store sealed index references, fetched entry descriptions, and immutable
payload records separately. Keys include durable session id, entry id,
payload key where applicable, representation version, and final
representation fingerprint. Index references retain file position for
prefix validation. Pending references never receive durable positions.

#### Evidence for cache validation

Use content fingerprints, not session id or a random activation generation,
to validate final representations. For each sealed entry, the host computes
a SHA-256 fingerprint over a deterministic serialization of its complete
bridge representation, including deferred payloads, together with the
representation version. Object keys are ordered, array order is preserved,
and JSON normalization is specified once and shared with entry projection.
Exclude `ord`, which is index metadata; include id, parent, timestamp,
kind-specific metadata, content layout, and payload values.

The sealed content revision is this representation fingerprint.
Descriptions, final key sets, and payload responses carry it and are stored
under it. A response for a different fingerprint cannot fill a record for
the current one. Fetching the complete entry is not required merely
to compare the server-provided fingerprint in its index reference.

The server also computes a cumulative prefix fingerprint, seeded with the
session id and representation version and extended with each entry's
ordinal, id, and representation fingerprint. Use an unambiguous encoding
for each hash input. Deliver each sealed index reference with its prefix
fingerprint, so a client can use the fingerprint at its last contiguous
stored reference without loading descriptions or hashing payloads.

The cursor carries session id, representation version, count, last entry id,
and prefix fingerprint. Validation compares all of them with the host's
current authoritative prefix. ID/count/anchor checks alone are insufficient.
Ordinary append extends the prefix; ordinary reopen of unchanged records
recomputes identical fingerprints. No activation-local generation is written
into immutable cache keys.

An edited/repaired file that retains ids but changes content or metadata
fails prefix validation. Send an authoritative index replacement, then
compare per-entry representation fingerprints: keep descriptions/payloads
whose fingerprints still match and invalidate the others, including loaded
and removed-key markers. A schema change uses a new representation version.
This is explicit history invalidation and replacement, not mutation of a
sealed representation in place.

Externally edited files are recognized on verified activation reopen;
watching files for edits during a running activation is outside this batch.
Until an online validation boundary, cached results are identified as
last-known data. The cache remains disposable and is not an authentication
boundary.

#### Writes and restoration

Persist only authoritative final payloads valid in the sealed layout. Never
promote a partial value to complete based on a seal flag alone. At seal,
persist requested final replacement values that were delivered and leave
unloaded payloads available for later fetch. Removed keys and pending
revisions are ineligible for the final payload store.

Implement transactions with the same contract in the in-memory test adapter
and IndexedDB adapter. The stored index prefix must not advance past index
references whose writes failed. Derive the cursor from successfully stored,
contiguous sealed references. Description or payload write failures do not
invalidate a successfully stored index prefix, but their availability must
remain missing or failed. Serialize overlapping writes or otherwise prevent
stale async writes from replacing newer repair results, across all
persistence instances and tabs sharing that database.

Each session's database index has a storage-local revision token, separate
from activation/attachment generations and server content fingerprints.
Read that token and the stored index head in the same transaction as the
baseline records. Every index append, truncation, replacement, deletion, or
repair must use a compare-and-set transaction: check the expected token and
head, change the index, and publish a fresh never-reused token and new head
in one transaction spanning the session record and index store.

Capture the baseline before the server validation/query that authorizes the
write. A later transaction must not substitute a freshly read token for the
baseline of an older server response. A never-created session has an explicit
absent baseline; deletion retains a revision tombstone so an old creation
write cannot pass an absent-state check after deletion and recreation.
Concurrent creation also uses compare-and-set.

If the token/head changed, make no index changes and return a storage
conflict. Reload the winning index and obtain fresh server validation before
preparing another mutable-index write. Do not retry old operations with a new
token or derive a cursor from records whose transaction lost. In-memory
display can keep its last server result with appropriate freshness while
storage catches up.

Immutable description/payload insertions may proceed independently under
their full fingerprinted keys. They cannot update the mutable index head or
make a mismatched representation current. Restoration joins them only through
the index that won the transaction. This protection belongs in the storage
adapter contract, implemented by both memory and IndexedDB; a process-local
write queue or cross-tab notification is not sufficient.

Restore entries and available payloads before network recovery. Refresh
metadata, validate history, replace obsolete pending state, and resume
owned live watches after reconnect. A missing or invalid cursor repairs
index records; retain descriptions and payloads only for entries and final
representations the repaired history still validates. Index repair must not
mark missing descriptions loaded. Version the new cache format rather than
migrating stripped records as though their payloads were complete.

Storage failure leaves authoritative in-memory data readable and does not
undo a seal. Return explicit errors for unsuccessful data retrieval. Multiple
tabs can fill missing immutable payload records without replacing complete
values with partial ones.

## Implementation sequence and tracker

Each implementation step includes its tests and corresponding documentation.
No commit is implied by this checklist.

- [x] Investigate allocation, event ordering, current synchronization, test
  seams, and browser consumers; write this proposed plan.
- [x] Specify append failure, final payload replacement/removal, independent
  index completeness, and reference-counted payload-watch ownership.
- [x] Specify failed-run suppression, non-writing disposal and verified
  reopening, selected-attachment ownership, representation validation, and
  delayed delivery in the first slice. Keep the ADR Proposed pending review.
- [x] Specify field-specific reference validation, selection cancellation
  across server commitment, and database-wide conditional index writes.
- [x] Specify ordinary-failure abandonment and separate creation/admission
  from selection, including unconfirmed submission and draft handling.
- [ ] **1. Establish the public contract and first failing test slice.**
  Add the persistence/storage/transport interfaces and migrate the bootstrap,
  stream, tool payload, seal, and client-recreation scenarios. Specify
  fetch/observe ordering, snapshot ownership, watch ownership, and payload
  completion explicitly. Add a `createPersistenceHarness` using existing
  fixtures and faux-provider setup, with immediate and controlled delayed
  subscriber computation. Hold ordinary diff work through start/update,
  then let seal force one final transaction from the last delivered baseline.
  Assert that intermediate wire diffs were not computed and that queued
  partial values cannot arrive after the final result.
  Make changes to test semantics explicit; do not mechanically rename a
  mirror and call it persistence.
- [ ] **2a. Implement stable ids and post-append notifications.**
  Add reservation/append support in `SessionManager` and id-bearing events
  plus post-append notifications in `AgentSession`. Exercise user, system,
  custom, assistant, sequential/parallel tool, error, abort, retry, and
  extension-replacement paths.
  Update exact event-order expectations intentionally. Preserve JSONL format
  and existing entry ids on resume. Review this checkpoint independently;
  ordinary successful append behavior must be covered before failure recovery
  is added.
- [ ] **2b. Implement failure termination and verified reopening.**
  Implement exposed-reservation tracking, the pre-fallback run-failure
  boundary, abandonment notifications, and run-exit cleanup with a healthy
  store. Separately implement failed-append rollback, suppression of Agent's
  synthetic failure-message persistence after store failure, non-writing
  finalization, and disk-write failure injection. Add the verified loader's
  limited tail-repair/refusal policy and field-specific reference checks.
  Exercise actual branch exports and compaction records. Both 2a and 2b are
  prerequisites for cutover.
- [ ] **3. Implement the host conversation contract and portable client.**
  Replace provisional renaming with explicit pending/sealed state keyed by
  stable ids. Implement fetch/watch boundaries, release, authoritative seals,
  final payload layouts, terminal attachment failure, and atomic session
  selection with operation-scoped cancellation reconciliation. Add content
  and prefix fingerprints to the index and queries. Implement abandonment
  delivery and creation admission receipts separately from selection.
  Wire production filtering, serialization, and demultiplexing into the
  test harness. Make the first vertical slice pass before broad migration.
- [ ] **4. Implement durable records and payload retrieval.**
  Add memory and IndexedDB adapters, cache versioning, transactional writes,
  offline reads, index-prefix repair, independent description/payload
  availability, fingerprint validation, database-wide compare-and-set index
  writes, and failure handling. Complete the
  recreate-client test using the same storage instance and assert that
  cached payload reads cause no server fetch.
- [ ] **5. Migrate lifecycle and convergence coverage.**
  Port existing scenarios to public reads and observations. Test exact
  requested payloads, atomic seals, stable UI keys, stale replies, and two
  clients with different payload demand. Include removed/reordered watched
  blocks, two consumers releasing the same shared watch, switching while
  handles remain alive, and unchanged-id history edits. Preserve meaningful
  lower-level protocol tests. Include healthy-store fallback abandonment and
  admitted creation whose selection is cancelled or disconnected.
- [ ] **6. Wire daemon and browser consumers.**
  Adapt Manager callbacks/read accessors and Connection conversation verbs.
  Update daemon preview, streaming, and GC reads without redesigning the
  activation registry. Add failed-activation eligibility and reservation-safe
  non-writing disposal. Exercise fail/write -> explicit reopen -> new
  successful run through a real Daemon before browser cutover.
  Move cache/pull/candidate ownership out of browser
  orchestration. Convert ViewModel/UI lifecycle checks and route the
  conversation through the tested persistence implementation. Replace the
  Project-home boolean creation result with distinct admission and selection
  outcomes, and persist unconfirmed submission markers in the draft adapter.
- [ ] **7. Complete cutover and verification.**
  Remove superseded conversation ownership and prefix/rename inference once
  all consumers migrate. Update exports, browser-smoke usage, glossary,
  permanent docs, and package instructions. Run acceptance checks and record
  automated and manual results before marking this ADR Implemented.

The server and client protocol cut over together. No permanent v1/v2
compatibility layer is planned. Intermediate adapters are implementation
scaffolding and must not remain as competing data owners.

## Test migration and acceptance

| Coverage | Existing starting points | Required assertion |
| --- | --- | --- |
| Core allocation and event lifecycle | coding-agent `test/session-manager/save-entry.test.ts`, `test/suite/harness.ts`, retry/event and extension regressions | First observable id equals the appended id; failed persistence rolls back and prevents reconcile/seal; hook replacements precede seal; no duplicate append |
| Bootstrap and streamed turns | `walking-skeleton.test.ts`, `mirror-integration.test.ts` | Public fetch/observe results preserve membership, parents, metadata, and exact demanded values |
| Observation and snapshot ownership | new persistence contract tests with controlled event ordering and mutable upstream values | Registration delivers a current snapshot without a gap; later upstream mutations cannot change published snapshots or diff baselines |
| Delayed subscriber computation | first persistence vertical slice with an injected scheduler | Start/update/seal can occur between deliveries; final values are exact without per-event wire diff computation |
| Cancellation and parallel execution | `streaming-edge-cases.test.ts`, `property-invariant.test.ts`, `integration-gaps.test.ts` | No pending item is incorrectly finalized or persisted; errors and aborts remain observable |
| Navigation, recovery, and extensions | `navigation-e2e.test.ts`, `recover-turn.test.ts`, git-stamp and send-anchor tests | Branches, recovery gates, custom entries, anchors, and presentation continuity survive |
| Attach and wire semantics | `initial-sync*.test.ts`, `bridge-client.test.ts`, `event-roundtrip.test.ts`, Connection helpers | Mid-turn attach and query/watch races neither miss nor duplicate data; real serialization is exercised |
| Failed-store recovery | pi-core failure injection, verified-loader tests, real Daemon and faux-provider integration | Fallback finalization performs no more writes; failed activation is not reused; explicit verified reopen permits a fresh successful run |
| Healthy-store abandonment | Agent listener-failure and persistence lifecycle tests, immediate and delayed schedules | Original pending entry terminates without a durable record; fallback error seals once under its own id; no partial payload survives |
| Attachment selection | daemon activation and portable persistence tests | Failed selection preserves A; target release before/after server commitment has explicit cancellation results; returning to A refreshes it without a second attachment |
| Creation versus selection | actual new-session admission, daemon, persistence, and composer/draft integration | Admission survives selection cancellation/disconnect; the daemon owns the continuing run; draft handling does not resubmit an admitted or unknown prompt |
| Durable restoration | `cache-policy.test.ts`, `cache-store.test.ts`, new persistence storage tests | Cursor acknowledges only stored index references; descriptions and payloads load independently; recreated client reuses final payloads |
| History representation validation | verified-loader and persistence cache tests | Ordinary reopen preserves fingerprints; changed content under unchanged ids invalidates the prefix and affected cached representations |
| Shared index ordering | two portable persistence instances on one database, memory and IndexedDB adapter tests | Delayed old appends, replacements, and creations lose transactional baseline checks after repair, truncation, or recreation |
| Verified reference rules | pi-core branch-export and compaction fixtures through the verified loader | Absent historical provenance is accepted; ancestry and compaction boundaries remain usable |
| Final layout and payload demand | new persistence contract tests and extension-replacement scenarios | Removed/reordered blocks cannot retain partial final values; consumers share watches and release independently |
| Browser integration | pipeline, boot, candidate, pull, store, and ViewModel tests | Browser adapters use the portable implementation; no external mirror or cache-write path remains |

Use the existing faux provider and production Manager. The in-memory link
must serialize messages and exercise the production handlers; test code
must not resolve payloads directly from `manager.document` on the client's
behalf. Keep real WebSocket/Daemon coverage for the wired path.

Retain the original behavioral intent of each migrated regression. Assertions
about `pending:*` spellings and `move` shapes become assertions about pending
state, stable ids, and explicit seals. Exact payload assertions must not pass
through lazy-stripping normalization. A client may expose a coherent subset
of loaded values; eventual equality alone is insufficient to prove correct
intermediate lifecycle behavior.

Add controlled interleavings for pull-before-update, pull-around-seal,
seal-before-first-observation, reconnect-during-tool, failed cache write,
superseded session, and concurrent immutable payload writes. Compare restored
reads with authoritative sealed records, and count network requests to verify
actual cache use.

The following contract regressions are mandatory:

1. Fail pi-core persistence after reservation and in-memory insertion.
   Verify rollback, terminal source failure, and refusal to reconcile or
   append until reopen; no successful seal is emitted. Then inject a partial
   append failure during a real faux-provider run through the Daemon. Verify
   no fallback writes, terminal failure and detachment, fresh Manager creation
   on explicit same-address reopen, reported tail repair, exact retained
   history, and a successful new append. Separately verify refusal for a
   corrupt header, malformed complete line, failed repair, and a cleanup/open
   race. A complete final record whose write reported failure is recovered
   only after verification.
2. Watch thinking/tool payloads, then let a `message_end` extension remove,
   replace, or reorder their blocks. Verify the final key set, terminal
   replacement/removal, rejection of old deltas, and final database values.
3. Persist 100 index references and only 10 descriptions, then recreate the
   client. Verify a 100-reference cursor, no unnecessary index retransmission,
   and on-demand fetch of an uncached description.
4. Acquire two consumers of the same live payload. Verify one server watch,
   continued delivery after the first release, cancellation after the last,
   and a fresh baseline on reacquisition despite a cached partial value.
   A one-shot fetch must create no watch.
5. Select the session and ingest a seal after `fetchSession` resolves but
   before `observe` is registered. Verify that the initial observation
   contains the sealed entry and that subsequent notifications remain ordered
   without a gap.
6. Retain a published pending snapshot and a subscriber baseline, then
   mutate the upstream partial object, including nested tool arguments,
   before delivering another update. Verify that the retained values are
   unchanged and that the next delivery advances the client to the exact
   new value.
7. Keep A's handle and payload demand alive while fetching B without
   selecting it. Verify that A stays live. Fail selection of B and verify A
   is unchanged; then select B successfully and verify A becomes stale with
   suspended demand and no second attachment. Select A again after it seals
   on the server and verify fresh final values with no stale-delta replay.
   Release handles independently and verify last-owner detach behavior.
8. Store a description and payload, reopen unchanged history, and verify
   identical fingerprints and cache reuse. Then change authoritative
   description or deferred content while preserving session id, entry ids,
   and entry count. On verified reopen, reject the old prefix fingerprint,
   invalidate affected cached values, retain unchanged representations, and
   fetch the new exact values. Include a representation-version change.
9. In the first slice, hold ordinary subscriber diff computation while an
   entry starts, updates, and seals. Verify the seal flush yields one coherent
   terminal insertion/update with exact requested final values, even if that
   subscriber never saw the pending entry. Check invocation counts to prove
   that delayed delivery did not merely queue already computed token diffs.
10. Export a branch containing a summary whose abandoned `fromId` target is
    omitted and verify reopening succeeds. Verify self-retaining and
    ancestor-retaining compactions, including label rechaining. Contrast
    these with an absent parent and an off-path compaction boundary, which
    must be refused.
11. Select A, begin selecting B, then release B's last handle on either side
    of the server attachment swap. Before commitment, cancellation preserves
    A. After commitment but before client initial-sync delivery, B is never
    published selected, B is detached, A is stale, and selection is empty.
    Assert the cancellation promise outcome, rejected late barriers, no
    automatic A restoration, and cancellation idempotence. Include a
    disconnect before cancellation acknowledgement.
12. Use two independent persistence instances and database connections. Hold
    A's old index write after server validation; let B truncate or replace the
    index, then release A's write. Assert storage conflict, unchanged winning
    index and cursor, and no retry using the old response with a fresh token.
    Cover deletion/recreation, a stale replacement as well as stale append,
    and independent writes of immutable payloads. Run the same contract
    against the shared-memory adapter and IndexedDB.
13. Throw after assistant A's start notification and before append with the
    store healthy. Let fallback B append. Verify terminal abandonment of A,
    no A in the persisted index or payload stores, one seal for B, valid
    final ancestry, rejection of delayed A values, and a clean subsequent
    run. Repeat while subscriber diff computation is delayed across the
    entire failure/fallback sequence, and while a cleanup listener throws.
14. Admit a first prompt through the real Daemon, then cancel selection or
    drop transport before its barrier arrives. Verify the selected-session
    outcome on each side of commitment, no abort/disposal of the admitted
    run, continued progress or eventual seal, a retrievable admission
    receipt and handle, and correct original-scope draft consumption.
    Drop the admission reply as well: the composer records uncertainty,
    survives reload without automatic resubmission, resolves the receipt
    after reconnect, and creates no duplicate session or prompt. Repeated
    same-operation requests join the admission; conflicting input fails;
    an absent receipt after daemon restart remains unknown.

Run targeted Vitest files from each affected package during implementation.
Run the bridge suite at cutover and repo-root `npm run check` after code
changes. Because pi-core and browser-smoke wiring also change, use the
repo-root non-e2e `./test.sh` for final cross-package verification. Refresh
package outputs when required to verify browser-smoke exports; follow the
repository's build authorization rules.

IndexedDB requires adapter-level coverage in addition to the memory contract
tests. No IndexedDB test runtime is currently declared. Choose a small pinned
test implementation or an available browser runner during the storage step;
memory-only coverage is not sufficient to claim transaction behavior works
in the browser.

Browser evaluation covers expanded thinking/tool cards through seal,
keyboard focus, send/viewport anchoring, unread and completion notifications,
background completion, branch peeking, abort/recovery, offline reload, and
reconnect after the server advanced. Use faux data. Human evaluation
supplements automated integration coverage; record anything not exercised.

## Completion criteria and remaining implementation choices

The batch is complete when the public persistence API is the only
conversation data owner used by the web client, stable ids and explicit seals
work through the actual daemon, migrated lifecycle tests pass, and a
recreated client reuses persisted payloads. There must be no second
application-writable DocumentMirror or browser-only cache coordinator.

Append failure and verified reopening, final-layout replacement, index and
representation validation, watch ownership, attachment selection,
selection cancellation, field-specific reference validation, shared-index
write ordering, abandonment, creation/admission outcomes, observation
ordering, and snapshot ownership are behavioral contracts specified above.
Their acceptance tests must pass before cutover. The ADR
remains Proposed until these decisions have been reviewed. Exact TypeScript
names and query/watch envelope encodings remain implementation choices.
A payload-key encoding must retain
the stated revision and replacement semantics. Any change to these behavioral
contracts requires revisiting this proposal rather than treating it as a
coding detail. Confirm reservation, append failure, and post-append event
behavior in pi-core tests before relying on them in the protocol.

This proposal uses the log/state/transient separation discussed in
[ADR 08](0008-object-kernel.md) without adopting its object router. It changes
the Document/Mirror boundary described in
[architecture](../architecture.md),
[data model](../core/data-model.md),
[protocol](../core/protocol.md), and
[sync](../core/sync.md). Update those current-truth documents as behavior
lands; until then this Proposed ADR is the plan.

Verification for this planning change: source and documentation inspection
only. No runtime tests, builds, or implementation changes have been made.
