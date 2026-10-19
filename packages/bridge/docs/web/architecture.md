# Web Client Architecture

This document describes the current web client. It covers the mechanisms and
invariants at the boundary between the browser UI, the browser-side protocol
client, persistence, and the browser-safe `core` and `viewmodel` packages.
The vocabulary is defined by the [glossary](../glossary.md). Document and wire
semantics are specified in [core data model](../core/data-model.md), [core
protocol](../core/protocol.md), and [incremental sync](../core/sync.md).

The client is address-driven. A Project and stem identify the Session being
viewed; the durable `sessionId` identifies the cache and the current Document.
The URL is the navigation source of truth. A browser tab owns one store and one
WebSocket client, but may open different Session addresses over that
connection.

## Layers

The web source is divided by responsibility:

- `app/` owns the shell, status notification wiring, the Store provider, and
  the document-level keyboard ring. It composes the chrome and the active
  surface; it does not own feature-specific RPC or state wiring.
- `infra/net/` owns the WebSocket, BridgeClient, RPC wrappers, route-driven
  boot, push ingestion, lazy pulls, and connection recovery.
- `infra/state/` owns the single client store, its three slices, and the
  memoized store-to-ViewModel projection.
- `infra/persist/` owns browser persistence adapters and address-to-cache
  identity lookup.
- `infra/lib/` contains small browser or store-free utilities such as routes,
  unread counting, media queries, notification permission, and image
  preparation.
- `render/` contains shared rendering primitives, Markdown, code highlighting,
  icons, shared resize/result helpers, and the side-pane shell (`PaneShell` +
  `usePaneMode`/`usePeekDrawer`/`useEdgeReveal`) that both docked panes
  (Sidebar, HistoryPane) render into.
- `features/<area>/` owns an area and its wiring: launcher, topbar, sidebar,
  conversation, composer, history, and viewer. Components and area hooks stay
  together, so RPC and store composition belongs with the area that uses it.
  `features/viewer/` owns the repository browser (ADR 14): `FileBrowser` is the
  container (target state, tree loading, content panes), `FileTree` is
  presentational over normalized nodes, and `browserTree.ts` builds those nodes
  from either a lazy directory listing or the diff directive's changed paths.

`App` is chrome composition only. It installs the connection and draft guard,
creates the ViewModel, composes the TopBar, Sidebar, conversation or Launcher,
history pane, repository browser, and toast surface, and supplies the callbacks that
are genuinely shared by the keyboard ring and a feature. `useSidebarShell`
and `useHistoryPaneShell` keep their pane's composition and chrome handles
(mode ownership, TopBar toggle, hover signal) in its own area.
`ComposeDock` and `Launcher` acquire their own store and RPC dependencies.

The web application imports `src/core` and `src/viewmodel` with source-relative
paths. This is intentional: Vite can hot-reload the browser-safe source
without a package rebuild or alias layer. The web TypeScript gate supplies the
browser and JSX environment; the core and ViewModel remain browser-safe pure
code. The host-side ownership model is described in [host runtime](../host/runtime.md).

The feature components consume ViewModel data and store selectors. Conversation
turn rendering, composer behavior, pane layout, and visual tokens belong to the
companion web design document; this architecture document only states their
ownership boundaries. The theme is a visual-token concern documented there and
needs no client code at all: the dark ladder is a media-gated `:root` block
beside `@theme` in `web/src/app/index.css`, so the app simply follows the OS
preference, with no stored preference and no state.

## Client Store

`infra/state/store.ts` creates one Zustand vanilla store with
`createClientStore()`. It is the single source of truth for the web UI. The
store holds the current `Document` root, not the `DocumentMirror` object. A
push is applied to the mirror by `BridgeClient`, then the resulting root is
published through `applyReplace`; immutable root replacement gives selectors a
stable change signal.

The protocol slice contains:

- `document`, the current Document root;
- `activeSessionId`, taken from the address-bearing initial-sync frame. It is
  the durable Session cache key from ADR 09, not the URL address;
- `currentProjectId` and `currentStem`, the address currently represented by
  the tab. A null stem is the Project home and a null Project is the launcher;
- `connection`, a discriminated `ConnectionState`. Its wording and severity
  live in `infra/state/connectionStatus.ts` — the single mapping consumed by
  both down-state surfaces (the TopBar chip and the Launcher full panel), so
  no other module phrases connection state;
- `projects`, models, thinking levels, and `devMode` from daemon information;
- `activeSessions`, the global active/streaming Session snapshot; and
- `sessionPages`, lazily fetched Project history pages. Each page is
  `loading`, `error`, or `ready` with `sessions`, `hasMore`, and the compound
  `SessionListCursor` in `nextCursor`.

`clearCurrentSession` is the one teardown operation for leaving a Session. It
clears the Document, `activeSessionId`, address, session-scoped expansion and
freeze state, pull state, draft state, the rendered-leaf override, and both
fullscreen browser. It can
retain a Project id to land on that Project's home. Detach, a Project switch,
and a failed open use this boundary rather than partially clearing fields.

A session-to-session switch does not go through it (the address is committed
optimistically), so `setCurrentSession` also closes the browser when the
address actually changes — it held a path or a commit pair read from the
session being left. A same-address re-assert (the initial-sync push after an
optimistic open, a reconnect replace) keeps it open. The browser drops any
reply whose fetch started under a different address, so a slow RPC cannot land
under the new session's header. The TopBar changes badge carries the same
guard in its own state: a sample read for a different stem is hidden until the
new session's fetch lands, so a switch cannot show the previous worktree's
dirt.

The composer slice contains `draft`, a discriminated union:

```text
idle
compose { text, images? }
edit { entryId, index, text, initialText }
```

It is the single source of truth for textarea content. `composerExpanded` is
separate visual state, so a non-empty compose draft can remain dormant while
the surface is collapsed. Draft actions promote idle state on typing or image
attachment, preserve attachments while text changes, and convert or clear
edit state only through explicit edit/commit paths. `blurDraft` reads Document
streaming and pending-steer state, which is the deliberate cross-slice seam.

The UI slice contains ephemeral view state: `focusedTurnId`, action and detail
expansion sets, `cardWrap` and `cardMarkdown`, frozen action-group and action
sets, `loadingPaths`, `pullTick`, the rendered-leaf override, history, the
browser target, and toast notifications. Expansion keys use
the first action's entry and block index; action keys use the entry and block
index. Manual toggles add keys to the corresponding frozen set, preventing
streaming auto-expansion from overriding user intent. A provisional-to-durable
`move` rewrites expansion, frozen, uncapped-detail, loading-path, and
focused-turn keys through `migrateExpandKeys` and `migrateFocusedTurnId`.

`renderLeafId` is the rendered-leaf override behind read-only branch peeking.
`null` follows the live leaf; a non-null value pins the projection to a
committed entry's root-to-leaf path without touching `status.leafId` — the
daemon never learns about a peek. `setRenderLeaf` accepts only committed
entries (sealed entries carry `ord`), clamping a `pending:` target to its
nearest committed ancestor, and normalizes pinning the live leaf back to
`null`. Divergence (`selectRenderDiverged`) is the mutation lock: while the
rendering leaf is pinned away from the live leaf, send, edit, and branch
navigation are blocked; the jump button is the return-to-live gesture. The
pin is session-scoped — `setActiveSessionId` clears it whenever a different
session activates (a same-id snapshot restore keeps it), so a pin can never
dangle into another session's tree and mutation-lock it.

The slices are deliberately one store rather than independent stores:
`clearCurrentSession` resets protocol, composer, and session-scoped UI state,
while `blurDraft` needs the Document status. `store.ts` stays free of React
and exposes the factory for unit tests. `store.tsx` creates the application
store context, `StoreProvider`, `useStore`, and `getStore` for imperative
connection and event paths.

## ViewModel Projection

`src/viewmodel/` is the pure projection boundary from a Document to renderable
data. `useViewModel` selects the Document, model catalog, current stem,
`pullTick`, and the UI slice's rendered-leaf override, then memoizes
`computeViewModel` using `viewModelCacheKey`. Its cache key combines the leaf
path identity, streaming text/thinking lengths, relevant status fields, the
current stem, the pull tick, and the override. The stem matters even when two
Documents are structurally equal; the pull tick matters when lazy values
arrive without a new path shape; the override matters so peek and un-peek
re-project over an unchanged Document (null and absent override share one
key — they resolve identically).

The projection first walks the effective leaf — the rendered-leaf override
when it resolves to a known entry, `status.leafId` otherwise — through
`parentId` and reverses the result into chronological order. Only that path
becomes the conversation ViewModel. It joins tool-result entries to their tool
calls, keeps lazy values nullable until pulled, and returns display
descriptors for user, assistant, system, user-bash, and git-change turns.
The joined tool-result descriptor carries pi's `durationMs` verbatim for the
card status line; the projection derives no timing of its own.
An upstream entry type the projection cannot classify becomes an unrecognized
system turn naming the source type and carrying the raw source entry; an
extension-owned custom entry becomes an extension turn; a named
non-conversation type (a context edit, a usage record) becomes a hidden
internal entry. No path entry is dropped, and the entry-kind and turn-kind
switches are exhaustive, making a new kind a compile error rather than a
silent omission. A system-role message is a prompt-section diff, not a
conversation turn: it projects to a system-prompt turn naming the sections it
changed, with the section text lazy.
Consecutive assistant entries merge into one assistant turn. Text does not
split the turn; the flat
block sequence preserves text/action order for the renderer.

Assistant identity is `turnKey`, not merely `entryId`: it is the first entry id
(or an entry id plus a block suffix if a future rule starts a turn mid-entry).
The renderer, previous-ViewModel reuse map, keyboard focus, and navigation use
this key. Unchanged TurnVM and block references are reused, allowing memoized
children to skip work when an unrelated part of the projection changes.

A streaming block's reference still changes on every delta, so a block view
that must stay quiet takes stable scalar props — entry id, block index, flags —
and reads its live text from the store rather than receiving it in props;
`TextBlockView` and `ThinkActionView` follow that rule. A collapsed think row
selects only the thinking's first line, so once that line is complete its slice
is stable and neither later deltas nor unrelated pull completions re-render it
(the pull tick is subscribed only while the field is still null).

The same discipline applies to chrome around the transcript, which is at risk
for a different reason: App hosts the projection and re-renders on every
document write, so anything it renders must bail on identical props — the
TopBar is memoized with stable callbacks (an inline arrow would defeat it),
and the shared icons are memoized over primitive props. The composer samples
its ledger through a primitive-valued selector (the cost label string) rather
than subscribing the entries object — whose identity changes per delta — with
the per-model breakdown computed only inside the transient popover that shows
it. The streaming turn's own shell (turn view, group headers) does re-render
per delta by design: the projection rebuilds that turn's blocks, and the leaf
views bail.

User turns compute sibling user messages with the same `parentId`, ordered by
timestamp. `newestLeafInSubtree` chooses the newest leaf when a sibling is
selected, so branch navigation enters the sibling's latest descendant rather
than stopping at the sibling message. The history projection separately builds
the user-message tree and its `LaneLayout` for the history surface.

ADR 10 git stamps are projected as a carried state and as ordered changes:

- the latest valid stamp on the active path supplies `gitIdentity` and the
  commit subject on later user turns;
- a prompt stamp has no standalone transcript item because its state is carried
  to the next user turn;
- a boundary stamp outside an open assistant turn becomes a `GitChangeTurn`; and
- `tool_end` and `turn_end` stamps observed inside an assistant turn become
  `InlineGitStamp` values positioned after the preceding action. Renderer-side
  `segmentBlocks` and `assignGroupGitChanges` place those values with the
  action group they follow.

The same stamp events supply the review surface's `DiffWindow`s, computed in
one pass over the path before the fold. Stamp events give every path position
a "commit in effect"; a user turn's window is its carried commit → the next
distinct commit observed later on the path (a branch-only same-commit stamp
does not end a window), and a stamp's window is the previous stamp commit →
its own commit. The live path's open-ended tail resolves to `"worktree"`; a
peeked path's open-ended tail resolves to nothing (the worktree is not the
peeked state), and a window is omitted whenever either end is unborn — no
honest pair, no diff offer.

`segmentBlocks` groups consecutive thinking and tool blocks for rendering;
text remains a separate segment. `actionPulls` declares thinking and tool-call
fields needed by visible actions, and `resultPullPaths` declares the lazy tool
result fields needed by an expanded action. These functions are the sole
ViewModel-to-pull mapping. Display helpers that need no Document access live
beside the projection: the apply-patch module parses Codex-style
`apply_patch` envelopes (streaming-tolerant, no disk access) into per-file
sections for the web card, and feeds the action summary/header (`patch: <file>
+N`), the `edit` kind (mutate hue), and the group summary's file list.

### Browser persistence runtime (ADR 17 step 12)

`restoreSession` + `localView` are the browser's offline half: at boot the
route address resolves through the localStorage address index to a durable id,
the persisted records and metadata hint produce a cached handle, and
`buildSessionDocument` paints the read-only Document before any request. The
wire half then authorizes history, takes the selection barrier, and drives
description and payload demand from `pendingDescriptionIds` and the document's
`missingPayloads`. `restoreSession` returning null (unknown address, no hint)
is the ordinary cold-boot path, not an error: the wire supplies everything.

### Projection readiness (ADR 17)

`src/viewmodel/projection.ts` is the pure readiness layer above the
persistence contracts. Each projection kind declares the descriptions it
requires: the **transcript** needs the rendered leaf path, **recovery** the
tail run, and **history** every user message and every label entry —
including off-path ones, because ancestry alone cannot tell which label
currently applies. `projectionReadiness` reports `loading` while a required
description is absent or in flight and `failed` when one failed or no longer
matches the reference it was requested for; `pendingDescriptionIds` lists
what to fetch next. A withheld description therefore never becomes an absent
label, an empty assistant, or a healthy recovery result.

`historyRows` builds topology from the complete index and text from
descriptions only: previews use the first-line/80-character rule the
description already applies, so opening history fetches no bodies. Label
entries are folded chronologically (last write wins, matching pi), and while
any label description is unresolved every row reports `labelResolved: false`
— unknown, not "no label".

`projectRecovery` derives the ADR 16 tail boundary from index plus
descriptions, without a single payload: `recoverableTurnFromFacts` is the one
shape logic, fed either by `recoverableFactsOf` over canonical entries or by
description facts (`hasText`, `toolCalls`, `stopReason`, `toolResult`). A turn
in flight reports `streaming` (recovery does not apply), and an unresolved
fact reports `loading`/`failed` rather than "not recoverable".

`buildSessionDocument` decodes references + descriptions + payloads into the
read-only Document the existing ViewModel consumes. Descriptions carry the
entry's non-body fields (`fields`), and payload bodies are overlaid per layout
key; the decode round trip is tested for every entry kind, so a new entry
field cannot silently drop. The result is null — with the missing description
or payload keys listed — until the projection is complete, so no body is ever
fabricated. The decoded Document is derived value only: it is never written
back, and the persistence client remains the single conversation owner.

## Network Layer

### Connection lifecycle

`useConnection` creates one `WebSocket` and one `BridgeClient` per connection.
The state machine is:

```text
connecting -> connected | init_failed
connected connection drop -> reconnecting -> unreachable
```

A socket being open is not enough to become connected. Initialization must
complete `getDaemonInfo` and `listActiveSessions` within 8 seconds, populate
Projects, model metadata, development mode, and the global active-session
snapshot, then open the route-driven address. Failure after the socket opens
is `init_failed` and can be retried without replacing the socket.

After a successful connection, drops count from one. Attempts below five are
`reconnecting`; attempt five and later are `unreachable`. `unreachable` still
auto-retries. The transport uses exponential backoff with a 500 ms base, a
5,000 ms cap, and up to 30% random positive jitter. Manual retry cancels the
timer, resets the attempt count, and connects immediately. A superseded or
disposed connection cannot write to the store or cache.

Connection state gates capabilities, never rendering. The store's document
is always the last known state of the watched session and renders whatever
the connection says: mutation surfaces (composer, keyboard ring) and RPC
paths gate on `connected`, while the TopBar chip and the Launcher's down
states carry the wording. At mount, the local half of boot paints the
document from the persisted conversation records in parallel with the first
connect, so a cold boot is the same shape as a reconnect that still holds its
document in memory.

### Per-connection modules

`connectionTransport.ts` adapts WebSocket send/receive to the browser-safe
`BridgeTransport` and owns the backoff calculation. `connectionPipeline.ts`
receives BridgeClient registry pushes only: a `sessions_changed` push
refreshes an already loaded Project page (never loading a collapsed one), an
`active_sessions_changed` push replaces the global active-session snapshot,
and a `pinned_models_changed` push replaces the pinned list. Conversation
frames (`replace`, `patch`, `persistence`, `payload`) do not pass through the
pipeline at all: the connection's persistence client consumes them, and the
conversation controller is the only writer of conversation state into the
store. After cleanup the pipeline is frozen — a superseded connection never
writes.

Each connection owns one persistence client (ADR 17), created in `useConnection`
from the tab-shared storage and address index and bound to the conversation
controller while the socket lives; a rebind drops the previous conversation
because its handles belong to the closed transport. The store keeps the last
painted document as a stale view until the route re-opens.

`devConsole.ts` hooks browser `console.log`, `console.warn`, and
`console.error` only when daemon information reports development mode. It
relays JSON-safe arguments through the `console` RPC while preserving the
original console call.

### The conversation controller

`infra/state/conversation.ts` is the browser's conversation-data owner
(ADR 17). Opening an address is `fetchSession` (read, no attach) then
`selectSession` (atomic, barrier-committed); adoption commits
`currentProjectId`/`currentStem`/`activeSessionId`, the address index entry,
and the route, then registers observation. The handle's observation events —
snapshot, index, metadata, availability, seal, abandonment — update the
controller's conversation state (index, metadata, descriptions, payload
bodies) and schedule a coalesced republish: one store write per animation
frame while visible and roughly one per second while hidden, so the token
cadence never becomes the render cadence.

The republish decodes the read-only Document with `buildSessionDocument`
(`allowMissingPayloads`: an unfetched body is null — the lazy convention the
ViewModel already renders from) and applies it to the store, bumping
`pullTick` so components re-declare lazy demand. A rendered-leaf change
(branch peeking) re-projects the same conversation data. While required
descriptions are still loading the previous paint stands; a different
session's adoption first clears the document so the old conversation never
lingers under the new address.

Demand mirrors the eager/lazy split of the wire projection it replaces:
descriptions for every index entry are fetched in one cache-first batch (the
decoded Document carries the whole session — branch graph, git stamps,
history — like the snapshot it replaced), the bodies of text, image, and
tool-call blocks are demanded eagerly (the transcript, action summaries, and
recovery facts render from them), and thinking, tool-result content/details,
and system sections arrive on demand through the pull queue. A pending
entry's slot is a live watch that streams and ends at its seal; a sealed slot
is a one-shot cache-first read. A seal's authoritative replacements land
directly; ids that leave the index (the provisional id a seal renames away)
drop their descriptions and bodies.

Boot is two halves. The local half, `restoreLocalConversation`, runs at mount
before the wire: a persistence client over an offline (no-op) transport reads
`restoreSession` + `localView` — the persisted sealed index, stored
descriptions and payloads, and the metadata hint — and paints with zero
requests, behind a race guard that never lets the cache overwrite wire data.
The wire half re-opens the route through the controller at initial connection
and every reconnect; a failed open clears the session state and writes the
Project route, because the address no longer resolves or an unflushed session
disappeared with the daemon. Reconnect keeps the painted document as the
stale view while the fresh selection revalidates.

### RPC and candidates

`useRpc` exposes typed wrappers for Session verbs (`prompt`, `abort`,
`discardSteer`, model and thinking changes, rename, and branch navigation),
address operations (`openSession`, `openProject`, `newSession`, `detach`, and
`closeSession`), Project/session listing, and Project file completion. It
centralizes failure toasts. `useBranchSelect` is the branch-target selection
matrix over `navigate`: a real branch switch when idle and following the live
leaf, a read-only rendering-leaf re-target while busy or already peeking.
`listFilesRpc`, `gitShowRpc`, `gitBaseRpc`, `gitDiffRpc`, `readFileRpc`, and
`listDirectoryRpc` are small store-free helper paths for the composer, the
git-change viewer, and the browser. The browser splits the two roles:
`gitDiffRpc` fetches the *directive* (file list, statuses, counts) and
`readFileRpc` fetches the *payload* (one path at one state) for the file pane
and for each expanded review section, which is diffed client-side by the
shared `DiffSections` renderer. `listDirectoryRpc` lazily lists one directory
per tree expansion. `gitBaseRpc` resolves a commit card's review base (its
first parent, or the empty tree for a root commit) so the browser opens a
commit against the right baseline. All four are attachment-free and absolutely
addressed; `openFileViewer` resolves a relative entry-point path against the
current Project cwd (via `infra/lib/paths.ts`) before opening the browser.

A session switch is the atomic selection of ADR 17: the host prepares the
target activation while the current attachment stays live, and the client
commits on the address-bearing barrier that carries the attempt's
`selectionId`. The RPC wrapper stages the requested address optimistically
and restores the previous address when the selection fails; the barrier is
the point where the target becomes authoritative. Attachment-bound verbs
carry the confirmed `selectionId` (the host rejects a stale id before the
command can have any effect) and refuse to run while a selection outcome is
unconfirmed.

`sessionList.ts` converts a `listSessions` reply into a Project page and records
the address-to-session identity for each row. The first page is ten rows; the
page's compound cursor is retained for load-more requests.

`latestSession.ts` resolves the `/@latest` target: the most recently active
live Session from the global snapshot, else the most recent durable Session
across Projects (each Project's first `listSessions` row), which the open then
activates.

### Lazy pull loop

Rendered actions enqueue `PullRequestItem` values into `pullQueue.ts` during
render. The queue schedules a microtask, and `useConnection` installs
`flushPullQueue` as its drainer. Components never demand a payload directly.
`pullLoop.ts` hands the drained field paths to the conversation controller,
which maps each to one payload slot (`payloadKeyOfFieldPath`): a live watch
for a pending entry, a cache-first one-shot read for a sealed one. There is
no polling — a pending slot's watch streams, a sealed slot's fetch resolves
once — and no retry loop: deliveries republish the decoded Document and bump
`pullTick`, so anything still missing re-declares on the next render, and a
reconnect's re-adoption does the same against fresh data.

## Browser Persistence

`addressIndex.ts` stores a bounded localStorage map from
`(projectId, stem)` to durable `sessionId`. The URL and Session list use the
address, while the ADR 09 cache uses the durable id. A miss is harmless: the
client opens without a cursor and receives a correct full replace.

`persistenceRuntime.ts` provides the tab-shared persistence adapters: one
`PersistenceStorage` (the IndexedDB adapter of `persistenceStorage.ts`,
degrading explicitly to the in-memory reference adapter when the database is
unavailable or blocked — the conversation stays usable, only durability
across reloads is lost) and the address → durable-id index over the existing
localStorage map. The ADR 09 entry cache (`entryCache.ts`) is no longer on
the live path: conversation records persist through the record store under
complete fingerprints, and old stripped-cache records never count as complete
payloads. Its retirement with the remaining superseded adapters is a later
ADR 17 step.

`public/sw.js` is the service worker: the notification vehicle (OS-channel
`showNotification`, which displays while the browser is backgrounded on
mobile) and the offline app shell. Its fetch handler serves navigations
network-first — so a redeploy is picked up immediately, the shell being
`no-cache` — falling back to the last cached shell when the daemon is down,
and serves `/assets/*` cache-first (content-hashed, immutable). Everything
else passes through untouched; the WebSocket RPC is not a fetch at all.
Requests are discriminated by mode and URL, never by re-implementing the
server's resource-vs-address path rule — the daemon stays the single
authority for what a path means. `sw.js` itself is served `no-cache` so
worker update checks see a new version promptly. The vite dev server is
unaffected: it serves no `/assets/*` paths, and network-first navigations
pass through while it is up. Registration (`app/main.tsx`) is
secure-context-only and failure is non-fatal. The worker only helps from the
second visit onward — a first visit with the daemon down has no installed
worker and no cached shell. The fetch policy is unit-tested by executing the
shipped `sw.js` with stubbed `caches`/`fetch` (`test/suite/sw-fetch-policy.test.ts`).

`prepareSwitch` loads a target Session's records and status hint, derives a
contiguous prefix cursor, and seeds the candidate mirror only when that cursor
is valid. Otherwise the switch uses a full replace path.

`draftPersistence.ts` persists only compose text, not edit drafts or image
payloads. An attached Session uses `s:<sessionId>`; the Project home uses
`p:<projectId>`; the launcher has no draft scope. Restore sets the scope key
before reading storage, and an imperative subscription writes changes to that
key, avoiding stale-scope writes during navigation. A `beforeunload` handler
warns when either compose or edit text is unsent. Browser storage failure
leaves the draft in memory.

### Submission lifecycle (ADR 17)

`submissions.ts` records every first-prompt submission durably before
anything can drop the tab: operation id, project, the draft scope it consumed
(`p:<projectId>`), and the submitted text. Attachments are deliberately not
recorded (the same quota rule as draft persistence), so an unconfirmed
submission's uncertainty stays visible even though image recovery is limited.
The record is the submission's authority across reloads and transports;
othing resends the prompt.

The conversation controller's `createAndSelect` reserves its selection-queue
position at initiation, so a navigation issued while admission is in flight
runs behind the creation's selection instead of being overtaken by it; a
pre-admission rejection or unknown outcome releases the position, and an
explicit navigation cancels the create's view intent (the reservation is
released, admission keeps being tracked, and an admitted run stays openable).
The outcome is tri-state and never conflated:

- **admitted** consumes the record — the draft must never return as unsent.
  A failed or cancelled view open surfaces an `admitted-unopened` notice
  instead (the session is also reachable from the active-session list).
- **rejected** restores the submitted text only where its revision still
  applies: the draft slot is filled only when vacant, so newer work typed
  during admission or at reload time is never overwritten.
- **unknown** keeps the record and surfaces an `unconfirmed` notice. Each
  new connection (and an explicit check) resolves the records against the
  daemon's receipts: admitted → cleared and surfaced openable, rejected →
  draft restored into a vacant slot, pending or a receipt missing after a
  daemon restart → still visibly unconfirmed, never a rejection.

The notices live in the store's UI slice and render in the HomeCompose
banner — the origin surface of creation. An unconfirmed submission gates
Enter in its scope: an explicit resend requires resolving or acknowledging
the uncertainty through the banner's actions (Check again queries the
receipt; Move to draft acknowledges the loss and returns the text only into
empty work).

## Browser Utilities and URL Model

`routes.ts` defines the complete URL projection:

```text
/                         launcher
/@latest                  alias — resolved at boot, never redirected (ADR 13)
/$proj                    Project home
/$proj/$stem              Session, including nested stems
```

`parseRoute` decodes each URL segment once and reconstructs nested stems.
`writeRoute` encodes segments and uses `history.replaceState`, so browser
history is not a second navigation state machine. The URL is read at initial
connection and every reconnect; unknown Projects fall back to `/`. The
Project home is unattached and provides the Project-scoped first-prompt
surface. A successful address-bearing initial sync commits the open Session
address and its cache identity; a failed open lands on the Project home.

Aliases (ADR 13) are single-segment routes beginning with `@` — a prefix no
Project id may carry, so the namespaces cannot collide. Boot
resolves `@latest` to the most recently active live Session from the global
active snapshot already fetched by initialization; when none is live it
falls back to the most recent durable Session across Projects (each Project's
first `listSessions` row) and opens it, which activates it — only when no
Session exists at all does it land on the launcher. While the alias view
holds, the pipeline suppresses the route write on address-bearing initial-sync
frames, so the URL keeps the alias form and the store holds the resolved
address. Any explicit navigation (open, Project switch, detach, first prompt)
clears the alias view and commits a real URL; a reload re-resolves, possibly
onto a newer session. The alias never enters the address index or the cache
key.

Other `infra/lib` modules have narrow boundaries:

- `unreadCounter.ts` exposes `UnreadMessageCounter`, which counts newly
  sealed, text-bearing assistant entries by Session identity, rebases on
  attach, and is independent of React. Thinking-only and tool-only entries do
  not count.
- `useMediaQuery.ts` provides reactive `matchMedia` state for responsive
  feature behavior.
- `notificationPermission.ts` caches browser notification permission and
  exposes the user-gesture request path separately from app notification
  policy.
- `imageResize.ts` validates supported image types, preserves small files,
  and uses browser bitmap/canvas APIs to resize oversized attachments before
  they enter the composer draft.
- `zoom.ts` owns the display scale: the step ladder, the `--ui-scale`
  publication on the document element (consumed by the `--fs-*` tokens in
  `app/index.css`), the `localStorage` device preference, and the touch
  pinch/double-tap handlers installed from `main.tsx`. Geometry that is
  px-measured and text-coupled (the History row pitch) reads it through
  `useZoomScale`.

## Reconnect Invariants

Reconnect is a new transport, not a continuation of the old WebSocket. The
old pipeline is frozen before a new one is installed. Initialization refreshes
Project metadata and the global active-session snapshot, drops cached sidebar
pages, and reopens the address currently in the URL.

When an address-to-session mapping and cache prefix are available, the client
paints the cached seed immediately and sends the cursor. A valid cursor yields
a delta initial sync; an invalid or absent cursor yields a full replace. Every
replace repairs the cache from the server and removes stale suffixes. The
server's address-bearing initial-sync frame replaces the seed's status and
scoped model data and establishes the current `activeSessionId`.

Session-scoped expand and freeze state is preserved across reconnect because
reconnect does not call `clearCurrentSession`. Initial sync and pull ticks make
visible lazy fields re-register. A provisional entry that seals during or
around reconnect is handled by the same move-key migration as a live patch, so
manual expansion, frozen behavior, and keyboard focus survive the identity
change. A deliberate detach, Project switch, or failed open does clear those
session-scoped values through `clearCurrentSession`.

Offline rendering is that invariant seen from boot: the document is always
last-known-state and always renderable, and a cold boot of a remembered
address is exactly a reconnect that still holds its document — the cache
supplies what memory would have. The service worker completes the picture at
the delivery layer: a reload while the daemon is down loads the cached app
shell, and the local restore renders the session from the IndexedDB cache.
The scope is session-content recovery on a direct open. The launcher,
session listing, alias resolution (`/@latest` needs the daemon), and
switching to a different session all require the wire and show their down
states without it; lazy fields of cached entries render unloaded until a
reconnect's initial sync re-registers them.

The correctness order is therefore: the route selects an address; the local
address index selects a possible cache identity; the cache supplies an
optional seed and cursor; the initial sync selects delta or replace; the server
Document and SessionRef become authoritative; and lazy pulls refill fields
that were intentionally omitted from the cache and wire projection.

## Related Decisions

The rationale for the client projection, selector-driven state, and layered
browser architecture was argued in ADR 07; the shipped Project/session URL
and SessionRef model in ADR 11; the cache and cursor design in ADR 09; the
git-stamp contract in ADR 10. Those ADRs are merged and deleted — git
history is the record. The three shipped client-facing slices are recorded
in [ADR 12](../adr/0012-activation-lifetime.md), which remains active.

This document is current truth; ADR citations are historical pointers, not
owners of behavior.
