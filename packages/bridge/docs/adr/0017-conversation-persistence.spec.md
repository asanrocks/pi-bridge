# ADR 17 landing plan

Baseline: `4f8f3c261`. **Nineteen
implementation commits have landed. One remains (18)**;
documentation-only commits are outside that count. This is a proposed
sequence, not permission to commit.

The previous three remaining steps were split into portable-client hardening,
browser reading/selection, browser creation/drafts, direct stable-id host
publication, ownership retirement, and final acceptance (13–18). Local
restore and metadata hints have landed; do not implement them again.

The behavioral authority is [ADR 17](0017-conversation-persistence.md).
Existing implementations and tests establish a foundation, not completion of
every acceptance gate. This plan was refreshed by source, test, and history
inspection; it records no new test execution.

## Landed foundation

| Commit | Delivered |
| --- | --- |
| `f01585662` | Contracts, serialized harness, stable ids, ordered authoritative publication |
| `cf2a8745a` | Abandonment, verified loading, store failure, derivation, initial fetch/watch/client APIs |
| `8d7e02a1f` | Failure/reopen verification and corrections |
| `fcd65a0ec` | Explicit host lifecycle, fingerprints, deferred subscriber computation |
| `ee57126ea` | Session-scoped reads, observation, live watches, portable client |
| `b90f317d9` | Sealed local records, shared-memory storage, cache-first content reads |
| `e73c84e47` | IndexedDB adapter with transaction and multi-connection coverage |
| `8110faaf9` | Baseline-before-validation authorization, stale-snapshot protection, reply revision/representation validation, final records for already-persisted references, and buffered seals |
| `daa06ad49` | Atomic selection and cancellation (`selectSession`/`cancelSelection`, barrier-committed swap, handle suspension/resume, unconfirmed outcomes, `selectionId`-bound commands) |
| `ac9276ae6` | Daemon-owned creation receipts (operation id reserved before creation, repeats join, conflicting input fails, admission without attachment, query-not-resend) |
| `89839ae29` | Projection readiness, facts-native recovery, description `fields` decode authority, read-only session Document |
| `fc91f52c5` | Network-free local restore, metadata hints in memory/IndexedDB, and public local views |
| `6258afe80` | Portable ownership, identity, and reconnect hardening (unique creation ids, retained watch demand across suspension, evidence-based `resolveSelection` + `currentSelection`, handle-ownership promotion, listener isolation) |
| `447cf12bb` | Browser reading, selection, and commands through the conversation controller |
| `7440817cf` | Durable browser creation submissions with reserved selection (draft revisions, submission records, unconfirmed-outcome resolution, admitted-unopened notices) |
| `ce070af3d` | Host lifecycle published directly under stable ids (reserved-id pending entries, seal-in-place, no provisional naming or move translation) |
| `d30b37c70` | Live session metadata through observation (publisher-owned metadata source, `Manager.setSessionRef`, status-only changes without index re-derivation) — the correctness fix the retirement depends on, split out of step 17 for separate review |
| `4f8f3c261` | Ownership retirement: the `pull`/`openSession` verbs, replace/patch document pushes, per-connection lazy subscriptions, the ADR 09 cache policy, `DocumentMirror`, and the ancestor guard are removed; a minimal `selection` barrier replaces initial sync; `Manager.metadata()` serves live metadata; superseded tests deleted or migrated to the patch-replica harness and `selectSession` |

Do not repeat these implementations. Extend their tests through the public
API and fix gaps before application cutover.

## Remaining commits and acceptance

Each commit includes its tests and corresponding current-truth documentation.
The browser remains usable throughout the sequence. Temporary coexistence
ends at cutover; permanent protocol compatibility is outside scope.

### 8. Close portable lifecycle and storage correctness gaps — landed

Scope: coordinator, record store, response validation, and the serialized
persisted vertical slice.

Source inspection at the baseline identifies concrete gaps to address:

- The client fetches the server snapshot before `authorize` reads the stored
  head. Compare-and-set cannot reject a stale server response if it adopts a
  newer storage token afterward.
- `fetchEntries` checks pending revisions but only state for sealed replies;
  `fetchPayload` can cache a response under the requested fingerprint without
  verifying that the response belongs to that representation.
- `recordSeal` skips immutable records for entries already in the persisted
  prefix. Final payloads/descriptions must still be fillable independently.
- Client recreation tests reopen through the network; direct storage reads
  establish adapter restoration but do not establish offline public handles.

Acceptance:

- Read the stored references/head/token before the server validation request.
  Hold an old response while another instance repairs, deletes, or recreates
  the index; the stale response cannot overwrite the winner. Conflict requires
  fresh validation, never reuse of an old response with a new token.
- Bind descriptions and payloads to session, representation version,
  fingerprint or pending revision, and valid layout keys. Delay a response
  across same-id content replacement, seal, abandonment, and source failure;
  it cannot fill or persist the wrong representation.
- Bootstrap, observe pending text and tool content, watch, seal under the same
  id, persist exact final values, recreate, and read through public handles.
  Establish the same result with subscriber computation held across
  start/update/seal. Assert exact terminal values and removals, no resurrected
  partials, and bounded diff/hash/copy work.
- Seal/layout/index/watch delivery is observably atomic. A seal between fetch
  and observation registration is present in the initial observation.
  Throwing/reentrant/released listeners and nested upstream mutations cannot
  corrupt snapshots or another owner's delivery.
- Final immutable records can be inserted even when their reference is already
  persisted. A description/payload write failure leaves a successful index
  commit intact and reports missing/failed availability accurately.
- Restore exactly 100 references with only 10 descriptions. The validated
  cursor acknowledges 100; demanded missing descriptions are fetched in
  batches. Cached final content reads require no network requests.
- Buffer seals during bootstrap writes; consecutive seals extend the validated
  prefix without per-seal server queries. Run stale-write and bootstrap/seal
  races through both memory and IndexedDB adapters.
- Carry representation version and prefix fingerprint in resumable cursors.
  Changed same-id history and schema versions invalidate only incompatible
  records. `baseline`/`authorize` are public and an address index lets a client
  read local records before querying the server; browser boot wiring follows in
  commit 12.
- Exercise the existing failure/reopen and healthy-store fallback behavior
  through production handlers. Retain the real Daemon failure/cleanup/reopen
  gate; outstanding ADR cases block browser cutover.
- Clarify that the portable coordinator uses injected effects while domain
  derivation helpers remain pure and all core dependencies remain browser-safe.

ADR acceptance: 1–6, 8–10, 12, 13, 15 as applicable to the portable boundary.

### 9. Implement atomic selection, cancellation, and reconnect — landed

Scope: Daemon/Connection selection operations, client queue, handle ownership,
live-demand suspension, reconnect, and command validation.

Acceptance:

- Fetch/observe unselected B without attaching or claiming live coverage.
  Prepare B while A remains live; failed preparation preserves A. Commit
  selection, freshness, and watch routing at B's operation-bearing barrier.
- Switching suspends retained A demand and stops its server watches. Reselect
  only after refreshing index/metadata/pending state; content sealed meanwhile
  resolves directly to the final value or removal.
- Test cancellation before swap, after commitment, before barrier delivery,
  and disconnect before acknowledgement. Late barriers cannot publish a
  released target, restore A, or detach a newer selection. Unconfirmed outcomes
  disable mutations and block subsequent selection until reconciled or the old
  transport has been replaced.
- Handles release independently. Last selected owner detaches without aborting
  the run; selecting null suspends retained handles rather than releasing them.
  Released handles cannot start or receive further work.
- Reconnect restores only confirmed selection and owned demand under a new
  generation. Old requests, queued updates, and terminal source failure cannot
  revive an obsolete attachment or retry execution.
- Bind attachment-bound mutations to the expected session and selection
  generation. Delay B's barrier after server commitment, then send a command
  from A's UI: reject it before any effect on B.
- Run selection races over the serialized harness and a real Daemon/WebSocket.

ADR acceptance: 7, 11; reconnect, ownership, and stale-delivery cases.

### 10. Implement daemon-owned creation receipts — landed

Scope: attachment-independent first-prompt admission, receipt queries, and
creation/selection queue integration. Browser draft presentation follows in
commit 12.

Acceptance:

- Reserve a client operation id bound to project, prompt, images, and options
  before activation creation. Equal requests join; conflicting inputs fail.
  Receipt lookup never resends the prompt.
- Admission is retained before selection and independent of execution success.
  Creation alone leaves A selected. Rejection disposes only an unadmitted
  activation; release, selection failure, and socket loss preserve an admitted
  run under ordinary streaming/GC rules.
- Lost admission replies resolve from another connection to the same daemon.
  Distinguish pending, admitted, rejected, and unknown; missing old-lifetime
  receipts after daemon restart remain unknown.
- Create-and-select reserves its queue position at initiation. Cancelling view
  intent cancels selection while sent admission remains tracked. A failed
  handle read or selection cannot relabel an admitted prompt as rejected.
- Test transport loss around admission/commit/barrier through a real Daemon.
  Prove one admitted run for repeated equal operations in that daemon lifetime.

ADR acceptance: 14, daemon and portable-client portion.

### 11. Adapt projections to explicit data readiness — landed

Scope achieved: the pure readiness layer and the read-only compat Document
(requirement sets, history rows without bodies, facts-native recovery, decode
round-trip per entry kind). Feeding the web store from it is commit 12.

Acceptance:

- Each projection declares and fetches required descriptions in batches and
  represents loading/failure explicitly. Withhold tail-run, off-path user, and
  label descriptions independently: no invented empty assistant, absent label,
  or healthy recovery result. Recovery actions require complete current facts.
- History topology uses the complete index. User previews follow the existing
  first-line/80-character rule from descriptions, without body requests.
- Fully loaded projections preserve branching, labels, git transitions,
  context edits, system/custom/bash rendering, steering, cancellation, and
  recovery. Bodies follow explicit demand.
- Derived compatibility snapshots are read-only projections of persistence.
  No adapter becomes another writable conversation owner.
- Entry-level UI keys survive seal; block-level state follows final layout
  replacement/removal, including extension reordering.

ADR acceptance: 16; navigation/recovery/git-stamp/ViewModel regressions.

### 12a. Browser persistence runtime: local restore and metadata hints — landed

Scope: `SessionMetadata` hints in the storage contract (memory + IndexedDB),
`ConversationPersistence.restoreSession(address)` and `SessionHandle.localView()`
(the network-free local half of boot), and hint write-through on the wire path.
Headless tests prove the local path issues no request and that the projection
layer renders a cached Document from it.

### 13. Harden portable ownership, identity, and reconnect — landed

Scope: close integration gaps in existing client contracts before the browser
depends on them. Source inspection at this baseline identified:

- Creation ids used an instance-local counter (`creation-1`, etc.), although
  daemon receipts outlive a connection and several clients share the daemon.
- Suspension closed active watches without recording their demand for resume;
  the retained-demand map was populated only for watches added while suspended.
- `resolveSelection()` cleared uncertainty locally without obtaining evidence
  from the server or replacing the closed old transport.
- Selection ownership was tied to the selected handle object: releasing that
  handle detached even when another handle for the same session still existed.

Delivered: globally-unique creation operation ids; per-owner retained watch
demand that survives suspension (a pre-suspension release still drops its
owner; resume re-acquires the rest, resolving an entry sealed meanwhile to its
final value or removal); the Connection-local `currentSelection` verb and the
async `resolveSelection` that reconciles on server evidence — the barrier
naming the attempt clears the fence directly, an in-flight attempt keeps it
standing, and a definitive host error is `failed`; handle-ownership promotion
(releasing the selected handle hands the unchanged attachment to another live
owner of the session; only the last detaches); and listener isolation in the
watch registry and observation delivery. Covered by the selection, creation,
observation, and watch suites plus the throwing-listener regressions.

Acceptance:

- Creation operation ids remain distinct across instances, tabs, and reloads.
  Persisted operation ids remain queryable after reload; equal explicit
  requests still join and conflicting input still fails. A missing receipt
  cannot turn a sent, unconfirmed operation into rejection or endless pending.
- Two owners watching the same payload survive suspension/reselection with
  independent release. Demand acquired before suspension resumes on a fresh
  boundary; releasing while suspended prevents reacquisition. Last-owner
  release stops delivery and no late frame revives it.
- Releasing one selected-session handle preserves other owners; releasing the
  last owner detaches without cancelling execution.
- Unknown selection outcomes stay fenced until server evidence or replacement
  of the closed old transport establishes authority. Reconnect restores only
  the confirmed target and owned demand, with fresh history validation and
  storage authorization.
- Delay the selection barrier and reply separately. Publication, freshness,
  watches, cancellation, and stale-command rejection match the ADR at every
  observable boundary, not just after the selection promise resolves.
- Public observations expose a coherent seal/layout/final-payload transaction;
  withheld computation and throwing listeners cannot expose intermediate
  domain-invalid state. Fix any gap found by these tests before browser work.
- Preserve the real Daemon failure/cleanup/verified-reopen gate and exact
  persisted vertical slice. Run affected portable, selection, creation,
  storage, and Daemon suites plus root check.

ADR acceptance: 1, 4–7, 9, 11, 13–15 at the portable boundary.

### 14. Switch browser boot, reading, selection, and commands — landed

Scope: transport/connection/URL wiring, store integration, projection
readiness, payload demand, and address lookup. The browser reads conversation
data through persistence; the store owns UI state and derived snapshots.

Delivered: the conversation controller (`web/src/infra/state/conversation.ts`)
is the browser's conversation-data owner — selection adoption (address, id,
route, observation), one-batch cache-first description demand, eager
text/image/tool-call bodies, pull-path→payload-slot demand for the lazy
bodies (pending = live watch, sealed = one-shot read), and rAF/1s-coalesced
republish of the decoded read-only Document; boot's network-free local half
over an offline persistence client; one persistence client per connection
bound to the controller; attachment-bound verbs carrying the confirmed
`selectionId` (refused while unconfirmed); the candidate-mirror switch path,
pipeline conversation handling, and ADR 09 cache write-through retired from
the live path; `payloadKeyOfFieldPath` moved to core; `SessionMetadata`
carries `inFlightTools`. Covered by the controller unit suite, the rewritten
pipeline suite, and the existing web/store suites; manual browser scenarios
(focus/send, unread, background completion, offline reload) remain to be
recorded before the final acceptance audit.

Acceptance:

- Boot restores address-resolved local records before network recovery.
  Offline reload reads available final content through public handles.
  Reconnect validates history before claiming current state or resuming demand.
  Old stripped-cache records never count as complete payloads.
- Route navigation uses selection barriers and cancellation; the web store
  owns UI/drafts and subscribes to persistence conversation snapshots.
  Browser code does not independently apply conversation wire changes.
- Every attachment-bound command carries the confirmed selection identity.
  Cached, suspended, disconnected, or unconfirmed state cannot mutate a
  different attachment. Preserve branch peeking, labels, steering, and recovery.
- Transcript, history/labels, and recovery request their required descriptions
  in batches and expose loading/failure. History previews do not fetch bodies.
  Expanded payload demand uses handle-owned watches.
- Keep the existing first-prompt UI functional during this intermediate
  commit: its admitted SessionRef must enter the same persistence selection
  path, without letting the legacy mirror become a conversation writer.
  Receipt-aware draft behavior is the next commit.
- Expanded cards retain entry state through seal. Verify focus/send, viewport,
  unread/completion, background completion, branch peek, abort/recovery, offline
  reload, and reconnect after server advancement with faux data.
- Database open/blocked/quota/write failures produce explicit degraded
  behavior; available authoritative memory remains readable.
- Run the bridge suite and root check. Record browser scenario results and
  untested cases; headless tests alone do not establish browser behavior.

ADR acceptance: 7, 11, 16 in the UI; offline, reconnect, and browser reading
cases.

### 15. Switch browser creation and durable submission state — landed

Scope: Project-home/launcher creation, composer draft revisions, operation
markers, and separate admission/selection outcomes.

Delivered: the selection queue gained a reservable position
(`ConversationPersistence.reserveSelection` → `SelectionReservation`): the
position holds the queue until `select` fills it or `cancel` releases it, and
the reserved selection runs the same task body as `selectSession` (fences,
barriers, cancellation). The web `createAndSelect` reserves at initiation,
records a durable submission (`web/src/infra/persist/submissions.ts`:
operation id, project, draft scope, submitted text — attachments deliberately
not recorded) synchronously before any await, and returns a tri-state
outcome: rejected restores the draft only where the slot is vacant (newer
work stands, both live and at reload resolution); unknown keeps the record
and surfaces an unconfirmed notice; admitted consumes the record and never
restores the draft — a failed/cancelled view open surfaces an
admitted-unopened notice with an Open action instead. An explicit navigation
(`openConversation`/`detachConversation`/`openProject`) cancels the in-flight
create's view intent (the reservation is released; admission keeps being
tracked and the admitted run stays openable). Each new connection resolves
the durable records against the daemon's receipts (`checkSubmission`):
admitted → cleared and surfaced openable; rejected → draft restored into a
vacant slot; pending/unknown (including a receipt missing after a daemon
restart) → visibly unconfirmed. The HomeCompose banner carries the notices
(Check again / Move to draft for unconfirmed; Open / Dismiss for
admitted-unopened), and Enter is gated while an unconfirmed submission is in
scope — a resend requires resolving or acknowledging the uncertainty. Covered
by the web conversation-create suite, the submissions unit suite, the
serialized-harness reservation suite, and real-Daemon transport-loss tests
(admission lost to socket loss resolved from another connection without
resending; a selection lost mid-swap leaves the activation reselectable; two
clients creating concurrently get distinct admitted runs). Browser scenarios
for the banner (manual send/reload/reconnect with faux data) remain to be
recorded before the final acceptance audit.

Acceptance:

- Before sending, save the operation id and submitted draft scope/revision
  independently of navigation. Consume only that revision on admission;
  preserve newer text, attachments, and edits.
- Admitted, rejected, and unknown are distinct UI outcomes. Selection or handle
  retrieval failure cannot restore an admitted prompt as unsent; provide a
  way to open the admitted session.
- Lost confirmation survives reload and resolves by receipt query without
  resend. Missing receipts after daemon restart remain visibly uncertain.
  Limited recovery of image/body data cannot erase the uncertainty marker.
- Create-and-select reserves its selection queue position at initiation.
  Cancelling view intent preserves sent admission tracking and an admitted run.
  Creation alone preserves the current selection.
- Test real Daemon transport loss around admission and selection, draft edits
  during admission, scope changes, reload, and two clients creating sessions.
  Record browser results; run changed suites, bridge suite, and root check.

ADR acceptance: 14 including draft/reload behavior.

### 16. Publish host lifecycle directly under stable ids — landed

Scope: Manager event projection, pending ancestry, authoritative append
publication, and reconciliation.

Delivered: `applyEvent` honors the reserved `entryId` on every message and
tool-execution event — pending entries live under their reserved id from the
first public event, and the authoritative `entry_appended` seals in place as
one whole-entry replace (id, parent, timestamp, `ord`, and the final content
layout — an extension-reordered layout replaces the streamed one; a duplicate
publication of a sealed entry is a no-op). A leaf change only targets a held
entry: system and custom messages are published append-first, so their
reserved ids must not take the leaf mid-flight (the dangling-leaf collapse the
git-stamp regression guards). Pending is `ord === undefined` everywhere it was
the `pending:` prefix — the ViewModel's provisional block/tool-status checks,
`leafPathKey`, initial-sync provisional skeletons, and the Connection's
pull-subscription rule. `entries_abandoned` is handled purely
(`abandonEntriesOps`: the ids plus dependents, leaf restored to a surviving
ancestor), shared with source-failure invalidation; the Manager keeps only the
abandoned-id resurrection guard. Reconcile seals a known ord-less entry in
place (the defensive path) and keeps the pending set in its stats view by
"id not in the file" instead of the prefix. The Manager's
reserved-id→provisional map, the `alreadyProvisional` skip, and the
`applyPersistenceTransitions`/`publisher.transition` reporting are removed.
The publisher consumes abandoned ids per id, so a drain that computed against
a stale view no longer silently drops an abandonment (found by the new
lifecycle suite). The ancestor guard is retained (it now defers only
genuinely unknown parents) and retires with the legacy naming in step 17.

Covered by `test/suite/stable-id-lifecycle.test.ts` (same id across
pending→seal→reopen with no seal move on the wire, parallel tools under their
own reserved ids, abandonment with a differently-id fallback, the
extension-reordered seal, and a fixture-file reopen with the same ids), the
migrated mid-turn-attach test (the pending skeleton under its reserved id,
each committed entry exactly once), and the updated mirror/streaming/
git-stamp/viewmodel suites. Cancellation, recovery, and reconnect flows are
exercised by the existing suites, which now run the stable path end to end.

Acceptance:

- Replace Manager's provisional-name/`move` translation with direct reserved-id
  lifecycle publication. Silent records are reconciled by durable id, without
  content/object-identity matching or mid-turn pairing heuristics.
- Observe a pending entry, seal it, persist it, and reopen it under the same
  id through the real Daemon. Cover parallel tools, extension layout changes,
  abandonment, fallback, cancellation, and reconnect during execution.
- Preserve the original ancestor-guard and reconnect/parallel-tool regressions
  before removing guards. Distinguish append order from branch order; pending
  references have no `ord`.
- Entry-level expanded state survives seal; reordered/replaced blocks
  reconcile their state against the final layout.
- Run affected pi-core, publisher, serialized lifecycle, and navigation suites,
  bridge suite, and root check. Update the corresponding permanent docs.

ADR acceptance: 1, 2, 6, 9, 10, 13, 15; stable-id cutover.

### 17. Retire superseded conversation owners and adapters — landed

Scope: old application mirror/pull/cache/candidate paths, exports,
browser-smoke, glossary, and permanent docs.

Acceptance:

- One application conversation owner remains. Remove old conversation writers,
  duplicate cache authority, candidate promotion, and browser-only pull/boot
  coordination. Retain generic patch/codec utilities where still useful.
- Migrate regression intent before deleting superseded tests. The browser
  subscribes to persistence and never applies conversation wire patches or
  derives payload availability from stripped-cache records.
- Retiring obsolete paths preserves all intentional user behavior; obtain any
  required approval for removals when the concrete diff is ready.
- Export browser-safe APIs and cover them in browser-smoke. Update vocabulary,
  architecture invariants, data model, protocol, sync, web docs, and package
  instructions to describe the actual single-owner system.
- Run affected targeted suites, the bridge suite, and root check; verify
  browser-smoke against refreshed outputs when builds are authorized.

ADR acceptance: single-owner cutover and removal of lifecycle inference.

### 18. Close regression migration and record final acceptance

Scope: remaining public-API regression migration, cross-layer acceptance,
performance evidence, and implementation status.

Acceptance:

- Map each of ADR 17's sixteen mandatory regressions to a test and result.
  Existing checked boxes alone are not evidence. Resolve gaps in earlier
  commits immediately when discovered; this commit is the final coverage audit.
- Migrate remaining save-entry/bootstrap/mirror, streaming/property/gap,
  navigation/recovery/git/anchor, initial-sync/roundtrip/Connection, cache/store,
  and web pipeline/boot/candidate/pull/ViewModel regression intent.
  Assert exact demanded values without lazy-stripping normalization or private
  client test shortcuts into `manager.document`.
- Cover pull-before-update, pull-around-seal, reconnect-during-tool, two clients
  with different demand, stale replies, cache-write failures, extension layout
  changes, and background completion through production boundaries.
- Record network requests, deferred diff invocations, copied bytes, and hash
  work for large tool payloads. Deferring frames while doing equivalent work
  per upstream event does not pass.
- Run the bridge suite, root check, refreshed browser-smoke, and final
  cross-package `./test.sh`. Record manual results and any untested cases.
  Outstanding mandatory acceptance blocks marking Implemented.
- Mark ADR 17 Implemented only after its gates pass. Fold verified current
  truth into permanent docs and retire the ADR according to its lifecycle.

## Ordering and verification

Use the listed order in the shared worktree. The gates are:

1. Portable persisted lifecycle correctness before selection.
2. Selection, receipt, projection, and real Daemon failure/reopen acceptance
   before browser cutover.
3. Browser acceptance before removal of superseded paths.
4. Complete regression evidence before marking Implemented.

For every code commit, run changed targeted suites and repo-root
`npm run check`; include affected pi-core suites for cross-package changes.
Run the bridge suite at browser cutover, ownership cleanup, and final closure.
Use final `./test.sh` for cross-package verification. Builds and `npm test`
invocations follow repository authorization rules.

Six remaining commits is a planning target. Split a commit if implementation
reveals an independent correctness fix that needs separate review; do not
combine acceptance gates merely to preserve the count.
