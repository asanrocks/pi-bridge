# ADR 17 landing plan

This plan starts at `cf2a8745a`. It proposes ten further implementation
commits, for twelve implementation commits including the two already landed.
Documentation-only commits are outside that count. No commit is implied by
this plan.

The behavioral authority is [ADR 17](0017-conversation-persistence.md).
Its checked implementation steps record code that exists; they do not
establish that every acceptance regression has passed.

## Baseline

| Landed commit | Delivered foundation |
| --- | --- |
| `f01585662` | Public contracts, serialized harness, reserved entry ids, ordered authoritative publication |
| `cf2a8745a` | Abandonment, verified loading, store-failure handling, derivation, fetch verbs, watch registry, initial portable client |

The remaining work must replace temporary behavior already present:

- `fetchSession` currently calls `openSession` and changes the attachment.
- The client derives references from the wire-stripped mirror, which cannot
  establish fingerprints of complete representations.
- Pending revisions and payload replies currently use placeholder zeroes.
- A payload watch performs an initial fetch without production live delivery;
  every available result is currently treated as terminal.
- Handles share the current mirror without session-scoped delivery ownership.
- Creation receipts are client-local; persistent storage is not implemented.

## Commit acceptance

Every commit includes tests for its behavior and corresponding current-truth
documentation. Keep the existing browser usable until the application switches.
Temporary coexistence ends at cutover; permanent protocol compatibility is
outside the scope.

### 1. Verify and complete failure/reopen behavior

Scope: pi-core failure handling and verified loading; Manager/Daemon cleanup.
This is a verification and correction commit, not a second implementation of
the already-landed foundation.

Acceptance:

- Inject actual initial-write, later-write, partial-write, and complete-write-
  then-throw failures through SessionManager and a real Manager/Daemon.
  Preserve prior history and leaf; publish no failed seal or fallback write.
- Failed stores refuse further mutation, reconciliation, and authoritative
  sync. Non-writing disposal produces no second file write.
- Concurrent explicit opens wait for cleanup and share one fresh verified
  Manager. Cleanup failure retains ownership and refuses reuse.
- Reopen reports the recovery copy and discarded bytes, preserves complete
  records, and permits a subsequent successful append.
- Refuse malformed complete records, malformed unterminated JSON, moving
  files, and failed backup/repair/normalization. Exercise supported migrations
  and actual exported branch/reference shapes.
- Throwing and reentrant listeners preserve ordered publication and terminal
  cleanup. Healthy-store fallback abandons A before publishing B.

ADR acceptance: 1, 10, 13, 15.

### 2. Publish explicit host lifecycle and deferred synchronization

Scope: canonical host conversation state, serialized protocol, subscriber
delivery, and fingerprint maintenance.

Acceptance:

- Reserved ids remain unchanged from first pending delivery through seal;
  actual append order assigns authoritative parents and ordinals.
- Host-supplied references carry fingerprints of complete content, including
  withheld payloads. Compute each unchanged sealed representation once per
  representation version within an activation; ordinary append extends the
  prefix instead of rehashing history.
- Pending revisions advance explicitly. Seal publishes final layout,
  replacements, and removals atomically, independently of turn completion.
- Extension replacement/reordering, abandonment, and source failure invalidate
  queued partials. Silent records remain discoverable without heuristic
  matching.
- Hold subscriber computation across start/update/seal: delivery contains one
  coherent final transaction. Instrument production diff/hash work and copied
  bytes; merely delaying already-computed frames does not pass.
- Final/error delivery bypasses cadence timers, and abort/queue clearing
  preserve effects-before-reply.

ADR acceptance: 2, 6, 9, 13, 15.

### 3. Complete portable reads, observation, and live watches

Scope: session-scoped one-shot host queries, portable coordinator, transport
injection, handle ownership, and production watch routing.

Acceptance:

- Fetch and observe B while A stays attached and live; dormant reads use
  verified history. Every request/reply identifies its session and revision.
- The coordinator owns references, descriptions, payload availability, and
  immutable snapshots independently of the old mirror.
- Observation atomically registers with a coherent current snapshot. A seal
  between fetch and registration appears without a gap.
- Pending available values keep watches live. Seal/removal/abandonment/source
  failure terminates once; stale replies cannot revive old revisions.
- Two owners share one initial fetch/backing watch. Late joiners receive the
  current value; releasing one preserves the other; last release cancels.
  One-shot reads never subscribe.
- Nested upstream mutations leave retained snapshots unchanged. Reentrant,
  throwing, and released listeners cannot corrupt delivery or other owners.
- Requests, values, and lifecycle tests traverse production serialization.
  Browser-safe coordinator dependencies are distinguished from pure helpers
  in the architecture invariant.

ADR acceptance: 4, 5, 6, 7 (unselected reads), 13.

### 4. Persist and restore with the shared-memory adapter

Scope: storage implementation and coordinator integration. This completes the
first vertical slice before broader application migration.

Acceptance:

- Fetch, watch streaming text/tool content, seal under the same id, persist
  final values, destroy the client, and recreate against the same storage.
  Exact cached descriptions/payloads resolve without network reads.
- Persist only final values explicitly validated by final layout/fingerprint;
  partials, removed keys, and abandoned entries never become cache records.
- Restore 100 references and 10 descriptions: the cursor acknowledges 100;
  description demand still fetches the missing 90 when requested.
- Conditional writes cover append, replacement, truncation, deletion, and
  recreation. Tombstones prevent stale recreation across shared instances.
- Separate received/persisted heads; buffer seals during bootstrap writes.
  Successful consecutive writes extend their own authorization without
  per-seal validation queries.
- A conflict changes nothing and suspends index writes until fresh server
  validation. Never rebase queued old seals onto the winner's token.
- Changed same-id content and representation versions repair membership while
  retaining matching immutable records. Storage errors preserve readable
  authoritative memory and cannot advance the persisted cursor.

ADR acceptance: 3, 8, 12, plus the persisted version of 2 and 9.

### 5. Implement IndexedDB with the same storage contract

Scope: browser adapter, cache versioning, offline address lookup, adapter tests.

Acceptance:

- Run the storage contract from commit 4 against the actual IndexedDB adapter
  using a pinned test implementation or browser runner.
- Two database connections exercise conditional-write races, transaction
  abort, bootstrap/live-seal overlap, deletion/recreation, and immutable
  inserts. Aborted transactions publish neither a new head nor partial data.
- Cold offline restore resolves the address and available final content.
  Old stripped-cache records never count as complete payloads.
- Database open/quota/write failures expose the specified degraded behavior.
  Schema upgrades and blocked connections have bounded, explicit outcomes.

ADR acceptance: 3, 8, 12 through the browser storage adapter.

### 6. Implement atomic selection and cancellation

Scope: Daemon/Connection selection operations, client queue, demand suspension,
reconnect, and attachment-bound command validation.

Acceptance:

- Prepare B while A remains live; failed preparation preserves A. Commit
  selection and watch routing only at the operation-bearing barrier.
- Switching suspends retained A demand. Reselection refreshes before demand
  resumes; an entry sealed meanwhile resolves to its final value.
- Test cancellation before swap, after commitment, before barrier delivery,
  and disconnect before acknowledgement. Late barriers cannot publish a
  released target, restore A, or detach a newer selection.
- Independent handle release preserves other owners; last selected owner
  detaches without aborting the run. Reconnect restores only confirmed
  selection and owned demand.
- Bind mutations to the expected session/selection generation. Delay B's
  barrier after server commitment, then send a command from A's UI: it must
  reject before effects on B.

ADR acceptance: 7, 11; reconnect and stale-delivery regressions.

### 7. Implement daemon-owned creation receipts

Scope: attachment-independent admission, receipt queries, creation/selection
queue integration; browser draft presentation follows in commit 9.

Acceptance:

- Reserve a client operation id before activation creation. Identical
  requests join; conflicting inputs fail. Receipt queries never resend.
- Publish admission before selection. Rejection disposes only an unadmitted
  activation; release, failed selection, and socket loss preserve an admitted
  run under ordinary daemon streaming/GC rules.
- Lost replies resolve through another connection to the same daemon.
  A missing receipt after daemon restart remains unknown.
- Create-and-select reserves its queue position at initiation. Cancelling
  view intent cancels selection while admission remains tracked.

ADR acceptance: 14 (daemon and portable client).

### 8. Adapt projections to explicit data readiness

Scope: transcript, history/labels, recovery, git stamps, and description schema
completion for all existing entry kinds.

Acceptance:

- Each projection requests its required descriptions and represents loading
  and failure explicitly. Withheld descriptions cannot invent empty entries,
  missing labels, or healthy recovery.
- Off-path user/label descriptions support history and labels without fetching
  bodies solely for previews. Recovery requires complete current tail facts.
- Preserve branching, git transitions, context edits, system/custom/bash
  rendering, steering, and recovery with fully loaded inputs.
- Derived compatibility snapshots are read-only projections of persistence;
  they do not become another writable owner.

ADR acceptance: 16; navigation/recovery/git-stamp/ViewModel regressions.

### 9. Switch the browser to persistence

Scope: connection/route wiring, store integration, payload demand, composer,
and draft adapter. The production browser now uses the new owner.

Acceptance:

- Boot, route selection, reconnect, and offline restore use persistence.
  The web store holds UI/draft state and reads conversation snapshots.
- Replace boolean creation results with admission and selection outcomes.
  Consume only the submitted draft revision; preserve newer edits and persist
  unknown-operation markers across reload without automatic resend.
- Expanded cards survive seal; release/switch changes owned demand correctly.
  Preserve focus/send, viewport, unread/completion, background completion,
  branch peek, cancellation, and recovery behavior.
- Browser transport receives the same explicit lifecycle tested headlessly.
  Run the bridge suite, root check, and recorded faux-data browser scenarios.

ADR acceptance: 14 (draft/reload), 16 in the UI, and browser acceptance cases.

### 10. Remove superseded ownership and close cutover

Scope: obsolete application mirror/pull/cache/candidate paths, regression
migration, exports, browser-smoke, glossary, and permanent documentation.

Acceptance:

- One application conversation owner remains. No browser-only coordinator,
  provisional-id matching, seal moves, or duplicate cache authority survives.
  Keep useful generic patch/codec utilities and protocol tests.
- Migrate remaining regression intent to public reads/observations with exact
  payloads. Every ADR acceptance item has a passing test or a documented
  outstanding verification; outstanding mandatory checks block completion.
- Run the bridge suite, root check, browser-smoke against refreshed outputs,
  and final cross-package `./test.sh`.
- Record manual results and untested cases. Mark ADR 17 Implemented only after
  all mandatory acceptance passes; fold verified current truth into permanent
  docs according to the ADR lifecycle.

## Ordering and checks

Use the listed order in this shared worktree. The principal gates are:
failure/reopen evidence after commit 1, explicit lifecycle after commit 3,
the persisted vertical slice after commit 4, and selection/creation/projection
acceptance before browser cutover.

For every code commit, run the changed targeted suites and repo-root
`npm run check`. Run affected pi-core suites for commit 1 and any later
cross-package changes. Run the bridge suite at browser cutover and final
cleanup; use final `./test.sh` for cross-package verification.

Builds and `npm test` invocations follow repository authorization rules.
Selecting an IndexedDB test dependency includes its exact pin, lockfile
review, and install-script policy. This plan itself records no test execution.
