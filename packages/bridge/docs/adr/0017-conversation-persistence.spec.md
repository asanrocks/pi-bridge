# ADR 17 landing plan

Baseline: `89839ae29` plus the commit landing this step. **Twelve
implementation commits have landed. Three remain (12b–14)**; documentation-only
commits are outside that count. This is a proposed sequence, not permission
to commit.

Commit 12 is split: the browser cutover needs two things the plan did not name,
discovered while wiring it. A cached offline Document needs session
**metadata** (the record store held only references, descriptions, and
payloads), and boot needs a **network-free local restore** on the persistence
client. Step 12a lands both plus the IndexedDB metadata store; step 12b swaps
the store and `useConnection` onto them.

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

### 12b. Switch browser boot, reading, and creation to persistence

Scope: transport/connection/URL wiring, store integration, payload demand,
composer, address lookup, and draft persistence. The production browser now
uses the portable owner.

Acceptance:

- Boot restores address-resolved local records before network recovery.
  Offline reload reads available final content through public handles.
  Reconnect validates history before claiming current state or resuming demand.
  Old stripped-cache records never count as complete payloads.
- Route navigation uses selection barriers and cancellation; the web store
  owns UI/drafts and subscribes to persistence conversation snapshots.
  Browser code does not independently apply conversation wire changes.
- Composer admission and selection are separate outcomes. Consume only the
  submitted draft revision; preserve newer edits. Persist unknown-operation
  markers across reload and resolve them without automatic resend.
  Admitted-but-unopened sessions remain accessible.
- Expanded cards retain entry state through seal. Verify focus/send, viewport,
  unread/completion, background completion, branch peek, abort/recovery, offline
  reload, and reconnect after server advancement with faux data.
- Database open/blocked/quota/write failures produce explicit degraded
  behavior; available authoritative memory remains readable.
- Run the bridge suite and root check. Record browser scenario results and
  untested cases; headless tests alone do not establish browser behavior.

ADR acceptance: 14 draft/reload portion, 16 in the UI, browser acceptance cases.

### 13. Retire provisional ids and superseded conversation ownership

Scope: bridge host/client cutover, old application mirror/pull/cache/candidate
paths, exports, browser-smoke, glossary, and permanent docs.

Acceptance:

- Replace Manager's provisional-name/`move` translation with direct reserved-id
  lifecycle publication. Silent records are reconciled by durable id, without
  content/object-identity matching or mid-turn pairing heuristics.
- One application conversation owner remains. Remove old conversation writers,
  duplicate cache authority, candidate promotion, and browser-only pull/boot
  coordination. Retain generic patch/codec utilities where still useful.
- Preserve the original ancestor-guard and reconnect/parallel-tool regressions
  before removing guards. Distinguish append order from branch order.
- Retiring obsolete paths preserves all intentional user behavior; obtain any
  required approval for removals when the concrete diff is ready.
- Export browser-safe APIs and cover them in browser-smoke. Update vocabulary,
  architecture invariants, data model, protocol, sync, web docs, and package
  instructions to describe the actual single-owner system.
- Run affected targeted suites, the bridge suite, and root check; verify
  browser-smoke against refreshed outputs when builds are authorized.

ADR acceptance: single-owner cutover and removal of lifecycle inference.

### 14. Close regression migration and record final acceptance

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

Seven remaining commits is a planning target. Split a commit if implementation
reveals an independent correctness fix that needs separate review; do not
combine acceptance gates merely to preserve the count.
