# Web Client Architecture

This document describes the current web client. It covers the mechanisms and
invariants at the boundary between the browser UI, the browser-side protocol
client, persistence, and the shared model package (`src/model/`, [ADR 26](../adr/0026-logical-components-and-physical-deployment.md)).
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
  boot, push ingestion, lazy pulls, and connection recovery. Its public entry is
  `index.ts`, which wraps only the app hooks (`useConnection`, `useRpc`,
  `useBranchSelect`, `useServiceWorkerSessionOpen`), the RPC verbs features call,
  and `enqueuePulls`; the connection pipeline, the session application, the boot
  policy, and the view port stay private. Features and the app reach the
  transport only through it.
- `infra/state/` owns the single client store, its three slices, and the
  memoized store-to-ViewModel projection. It exposes two entries: `index.ts`
  (the store, the selectors, and the capability modules — no JSX, so the bridge
  suite can drive it under Node) and `react.ts` (the store context and the
  hooks). A slice can be split or renamed without touching feature imports. Both
  doors declare the modules they wrap; `index.ts` is additionally declared
  DOM-free, so re-exporting a `.tsx` module from it fails the boundary check
  rather than breaking the Node suite.
- `infra/persist/` owns the browser persistence adapters — the entry cache and
  the address index — behind `index.ts`, which wraps exactly those two modules.
- `infra/lib/` contains small browser or store-free utilities such as routes,
  unread counting, media queries, notification permission, clipboard writes,
  secure-context guidance, image preparation, and the one OS-notification path
  (`userNotification.ts`). It is a declared shared leaf, not a component: its
  modules are independent, so the UI imports the file it needs and the directory
  grows no barrel that would become a grab bag.
- `render/` contains shared rendering primitives, Markdown (with a path-aware
  URL policy in `rehypeUrls.ts` replacing Streamdown's URL-origin harden pass
  so repository-relative paths stay verbatim while dangerous schemes are
  stripped), code highlighting
  (`shiki.ts` plus `lang.ts`, whose path-to-language table is generated from
  GitHub Linguist and filtered to the grammars the bundle can load),
  icons, the centered `Dialog` portal surface, the anchored `Popover` panel that
  every popover, picker, and menu composes together with the panel layer that
  counts the open ones (`panelLayer.ts`, what a pointer-driven surface such as
  the hover peek holds itself for), shared resize/result helpers, and the
  side-pane shell (`PaneShell` +
  `usePaneMode`/`usePeekDrawer`/`useEdgeReveal`) that both docked panes
  (Sidebar, the right pane's two views) render into.
- `features/<area>/` owns an area and its wiring: launcher, topbar, sidebar,
  conversation, composer, history, git, and viewer. Components and area hooks stay
  together, so RPC and store composition belongs with the area that uses it.
  `features/git/` owns the repository pane: `GitPane` is the docked view
  (the commit graph with refs annotated on the commits they name and the
  worktree checkout named on hover), `commitGraph.ts` places its lanes,
  `gitRefs.ts` holds the annotation join and label rules, and `ResetDialog`
  with `resetTargets.ts` is the pane's one write: the reset confirmation and
  its destination rows. Its data is RPC state, never Document or ViewModel
  state.
  `features/viewer/` owns the repository browser (ADR 14): `FileBrowser` is the
  container (target state, tree loading, content panes), `FileTree` is
  presentational over normalized nodes, and `browserTree.ts` builds those nodes
  from either a lazy directory listing or the diff directive's changed paths.
  `browserHeading.ts` derives the header's surface and title from the target
  pair; a commit target's title expands into the commit's details, one
  `gitHistory` read with its full message issued by that expansion, never on
  mount.

`App` is chrome composition only. It installs the connection and draft guard,
creates the ViewModel, composes the TopBar, Sidebar, conversation or Launcher,
the right pane, repository browser, and toast surface, and supplies the callbacks that
are genuinely shared by the keyboard ring and a feature. `useSidebarShell`
keeps the left pane's composition and chrome handles in its own area;
`useRightPaneShell` (app) owns the right pane's dock and its two views — the
conversation graph (`features/history/`) and repository history
(`features/git/`) — because the two views share one `PaneShell`, one width
preference, and one `--history-w` gutter: the right edge holds one pane at a
time.
`ComposeDock` and `Launcher` acquire their own store and RPC dependencies.

The web application imports the shared model door (`src/model/index.ts`) with
source-relative paths. This is intentional: Vite can hot-reload the
browser-safe source without a package rebuild or alias layer. One door rather
than the two layers behind it is what keeps the browser from naming an
implementation — the door re-exports `core` and `viewmodel` whole, and it is the
aggregate the layer table allows from `web/src`: a module that reaches
`core/index.ts` or `viewmodel/index.ts` fails the boundary gate. The building
blocks the door does not carry (the wire envelopes' type-only contract, the
reactor, command vocabulary, build identity) are named individually, and a
component whose own contract is narrower — the Session component names the
Document and Replication entries plus the Protocol contract — keeps naming that
door, which is the manifest's ordinary outside-world rule. The web TypeScript gate supplies the browser and JSX
environment; the model remains browser-safe pure code. The host-side ownership
model is described in [host runtime](../host/runtime.md).

`web/src/infra/` is a component root: `session/`, `net/`, `state/` (with
`index.ts` and `react.ts`), and `persist/` are components, and `lib/` is the one
declared shared leaf. Feature and app code imports a component's `index.ts`; the
boundary gate (`scripts/check-bridge-boundaries.mjs`) rejects a private import
and an undeclared directory, so a new infrastructure directory is a table entry
rather than an accident. The dependency direction is part of the table too:
state and persist may reach `lib` and the pure layers, transport may also reach
state, persist, and the Session component, and nothing under `infra/` may reach
`features/`, `app/`, or `render/`.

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
stable change signal. An address-bearing publication goes through
`commitObservation` instead: the address, the durable session id, the
document, and its revision land in one store write, so a subscriber can never
observe a document under an address it does not belong to (the address change
also closes the viewer portals and a session-id change clears the peek pin —
the side effects `setCurrentSession` and `setActiveSessionId` used to apply
in separate writes).

The protocol slice contains:

- `document`, the current Document root;
- `activeSessionId`, taken from the address-bearing initial-sync frame. It is
  the durable Session cache key from core/sync.md, not the URL address;
- `docRevision`, the document revision, published with the document as one
  store write. The wire pipeline publishes the mirror's monotonic revision
  (advanced by wholesale replaces and same-id entry-root replacements);
  publishers outside the mirror — cache restore, cache seeding — advance the
  store's own counter, so every publication moves the revision. It covers
  content changes the structural projection key cannot see;
- `docAuthority`, the loading tri-state's source: how the published
  document relates to the rendered address. `authoritative` — confirmed by
  an address-bearing initial sync (`commitObservation`; live patches after
  it keep it — a mirror flush extends the committed document). `seeded` —
  the address's own last-known state painted from the local cache
  (`paintLocalDocument`), awaiting the initial sync. `staged` — not this
  address's document: an optimistic address change (`setCurrentSession` — a
  staged navigate keeps the previous session's document published under the
  new address) or the teardown/empty placeholder. A navigate rollback
  re-commits the previously committed view's address pair through
  `commitAddress` (with the mirror's committed root as the repainted
  document), restoring `authoritative`. The renderer derives the pending
  skeleton and the seeded continuation skeleton from it (a staged document
  renders untouched), and the projection gates the ADR 16 recovery
  derivation on `authoritative`;
- `currentProjectId` and `currentStem`, the address currently represented by
  the tab. A null stem is the Project home and a null Project is the launcher;
- `connection`, a discriminated `ConnectionState`. Its wording and severity
  live in `infra/state/connectionStatus.ts` — the single mapping consumed by
  both down-state surfaces (the TopBar chip and the Launcher full panel), so
  no other module phrases connection state;
- `projects`, models, thinking levels, and `devMode` from daemon information;
- `queue`, the global queue: every Inbox and Later Session, ordered Inbox →
  Later, then placement stamp descending, plus the `queueRevision` its applied
  frame carried, the `completions` log the notification hook drains, and
  `unreadCompletions` — the addresses whose completion this page has not read,
  per page and in memory, which the TopBar badge turns into its novelty dot;
  and
- `sessionPages`, lazily fetched Project history pages. Each page is
  `loading`, `error`, or `ready` with `sessions`, `hasMore`, and the compound
  `SessionListCursor` in `nextCursor`.

`clearCurrentSession` is the one teardown operation for leaving a Session. It
clears the Document, `activeSessionId`, address, session-scoped expansion and
freeze state, draft state, the rendered-leaf override, and both fullscreen
browser. It can
retain a Project id to land on that Project's home. Detach, a Project switch,
and a failed open use this boundary rather than partially clearing fields.

A session-to-session switch does not go through it (the address is committed
optimistically), so `setCurrentSession` also closes the browser when the
address actually changes — it held a path or a commit pair read from the
session being left. A same-address re-assert (the initial-sync push after an
optimistic open, a reconnect replace) keeps it open. The browser drops any
reply whose fetch started under a different address, so a slow RPC cannot land
under the new session's header. The TopBar repository menu carries the same
guard in its own state: a sample read for a different Project cwd is ignored
until the new Project's read lands, so a switch cannot show the previous
worktree's dirt.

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
sets, `pullTick`, the rendered-leaf override, history, the browser target and
each Project's browser memory (`browserMemory`: the last target it showed — minus
the line and heading anchors — plus the tree's expansion and collapsed sets,
keyed by Project cwd. The browser is chrome, so the two chrome entry points resume that target,
and a close would otherwise fold the tree back to its root because the portal
unmounts), and toast notifications. Expansion keys use
the first action's entry and block index; action keys use the entry and block
index. Manual toggles add keys to the corresponding frozen set, preventing
streaming auto-expansion from overriding user intent. Sealing keeps an entry's
id, so expansion, frozen, and focus keys need no migration.

`renderLeafId` is the rendered-leaf override behind read-only branch peeking.
`null` follows the live leaf; a non-null value pins the projection to a
sealed entry's root-to-leaf path without touching `status.leafId` — the
daemon never learns about a peek. `setRenderLeaf` accepts only sealed
entries (sealed entries carry `ord`), clamping an unsealed target to its
nearest sealed ancestor, and normalizes pinning the live leaf back to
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
data, and it is one component: `index.ts` is the only public entry (thin value
re-exports), `contract.ts` is its type-only contract, and the implementation
modules are private: `projection` (the fold over the leaf path), `turns`
(structure pass and turn identity), `blocks` (flatten pass and block identity),
`timing` (turn-span and deliberation estimates), `usage` (context accounting),
`git-changes`, `agent-mail`, `viewModelProjection`, `identity`, `navigation`,
`summary`, `pulls`, `models`, and the sibling parsers. The entry
declares the modules it may re-export, so a new helper beside them stays private
until it is added to that list. `scripts/check-bridge-boundaries.mjs`
enforces both directions — an outside import may reach only the entry or the
contract, and the component may import only browser-safe `core` — so React,
the store, the transport, persistence, and Node cannot enter the projection.
`ViewModelProjectionInput` names every projection dependency explicitly: the
Document, the model catalogue, the published revision, the session scope, the
pull tick, the rendered-leaf override, wire authority, and expanded thinking
keys. `useViewModel` selects those values and passes them to the instance's
`createViewModelProjection`, which owns the cache key, the last ViewModel, and
the previous-ViewModel reuse; the React adapter builds no key and tracks no
previous VM. The cache key combines the leaf path identity, streaming text
and expanded-thinking lengths
(collapsed thinking blocks cap at empty vs. non-empty so `thinking_delta`
frames do not invalidate the projection while collapsed), relevant
status fields, the current stem, the pull tick, the revision, the override,
the model catalog identity, and the confirmation flag. The stem matters even
when two Documents are structurally equal; the pull tick matters when lazy
values arrive without a new path shape; the revision matters because a
same-id entry-root replacement can change content the structural keys never
read; the override matters so peek and un-peek re-project over an unchanged
Document (null and absent override share one key — they resolve identically);
the catalog matters because the context percentage is computed against each
model's context window; the confirmation flag matters because it gates the
ADR 16 recovery derivation, so a provisional→confirmed flip re-projects even
when every structural input is unchanged — a cache-seeded broken tail stays
recovery-less while unconfirmed and gains its recovery row once the wire
confirms the interruption.

The projection first walks the effective leaf — the rendered-leaf override
when it resolves to a known entry, `status.leafId` otherwise — through
`parentId` and reverses the result into chronological order. Only that path
becomes the conversation ViewModel. It joins tool-result entries to their tool
calls, keeps lazy values nullable until pulled, and returns display
descriptors for user, assistant, system, user-bash, and git-change turns.
The joined tool-result descriptor carries pi's `durationMs` verbatim for the
card status line; the projection derives no tool timing of its own. It does
carry one estimate: each assistant turn's span (`turnStartedAt`, `totalMs`,
`toolMs`) and each user turn's deliberation interval (`thoughtForMs`), all
wall-clock differences over entry seals — pi records no turn total, and a
turn's details ledger needs one. The tool split subtracts the assistant-generation
windows, so parallel tools count once (the per-batch maximum), not once each.
An upstream entry type the projection cannot classify becomes an unrecognized
system turn naming the source type and carrying the raw source entry; an
extension-owned custom entry becomes an extension turn; a custom message whose
details carry agent mail (`bridge: "agent_message"`) is classified by that data
and never by parsing the envelope text: mail from an ancestor projects to an
agent-mail turn at its arrival position, while mail from a sub-agent (or a
sibling, or a legacy entry without a recipient) becomes a chronological
agent-message action inside the receiving assistant turn (or a standalone
system turn with no open assistant turn). Nothing folds into the spawn card
that created the sender. A named non-conversation type (a context edit, a
usage record) becomes a hidden internal entry. No path entry is dropped, and
the entry-kind and turn-kind switches are exhaustive, making a new kind a
compile error rather than a silent omission. A system-role message is a
prompt-section diff, not a conversation turn: it projects to a system-prompt
turn naming the sections it changed, with the section text lazy.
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

Renderer-side grouping carries the same identity discipline. `segmentBlocks`
and `assignGroupGitChanges` are prefix-stable — a group only gains actions at
its end and a git stamp only attaches after the action it follows — so
`AssistantTurnView` passes its previous result back in and unchanged segments,
action lists, and per-group stamp lists keep their identity. Rebuilding them
per delta would defeat every `ActionGroupView`'s memo and re-render the whole
transcript on each streaming commit.

The same discipline applies to chrome around the transcript, which is at risk
for a different reason: App hosts the projection and re-renders on every
document write, so anything it renders must bail on identical props — the
TopBar is memoized with stable callbacks (an inline arrow would defeat it),
and the shared icons are memoized over primitive props. The composer samples
its ledger through a primitive-valued selector (the cost label string) rather
than subscribing the entries object — whose identity changes per delta — with
the per-model breakdown computed only inside the transient popover that shows
it. The streaming turn's own shell (the turn view) still re-renders per delta
by design: the projection rebuilds that turn's blocks. Its groups do not — only
the group whose actions changed (the trailing one) receives new references, so
settled group headers bail.

User turns compute sibling user messages with the same `parentId`, ordered by
timestamp. `newestLeafInSubtree` chooses the newest leaf when a sibling is
selected, so branch navigation enters the sibling's latest descendant rather
than stopping at the sibling message. The history projection separately builds
the user-message tree and its `LaneLayout` for the history surface.

Git stamps (host/git-stamps.md) are projected as a carried state and as ordered
changes:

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

`segmentBlocks` groups consecutive thinking, tool, and agent-message blocks for
rendering; text remains a separate segment. `actionPulls` declares thinking and tool-call
fields needed by visible actions, and `resultPullPaths` declares the lazy tool
result fields needed by an expanded action. These functions are the sole
ViewModel-to-pull mapping. A view subscribes to `pullTick` only while it still
owes a pull (a missing field): a settled view must not re-render when an
unrelated ingest lands, which at group level would mean every group in the
transcript. Display helpers that need no Document access live
beside the projection: the apply-patch module parses Codex-style
`apply_patch` envelopes (streaming-tolerant, no disk access) into per-file
sections for the web card, and feeds the action summary/header (`patch: <file>
+N`), the `edit` kind (mutate hue), and the group summary's file list.

## Network Layer

### Connection lifecycle

`useConnection` creates one `WebSocket` and one `BridgeClient` per connection.
The socket holder and the application's Session component instance live in
`sessionApp.ts`; `useConnection` writes the client on open and clears it on
close, holds one React ownership of the component for its lifetime, and asks it
to resolve the route at boot and after every reconnect.
The state machine is:

```text
connecting -> connected | init_failed | build_mismatch | auth_required
connected connection drop -> reconnecting -> unreachable
```

A socket being open is not enough to become connected. Initialization must
complete `getDaemonInfo` within 8 seconds, populate Projects, model metadata,
development mode, and the queue, then open the route-driven address. Failure
after the socket opens is `init_failed` and can be retried without replacing the
socket.

When the daemon runs with `--auth`, its first frame is an auth challenge rather
than the queue snapshot. The client answers with the password from the magic
URL fragment (`#auth=...`, captured at boot and removed with `replaceState`) or
the remembered password in `localStorage`; only `auth_ok` starts the normal
protocol, and `auth_failed` clears the remembered value and sets
`auth_required` so `AuthDialog` can prompt. A submitted password is remembered
only after `auth_ok`, so every reconnect authenticates automatically. The
dialog is the only remedy in `auth_required`, and the connection does not
auto-retry while it is waiting for the user.

`getDaemonInfo` also carries the daemon's `build` stamp, checked before anything
else the reply reports is applied — the browser half of
[core protocol](../core/protocol.md), "Build identity"
(`infra/net/buildMismatch.ts`, with the app's own stamp compiled in by
`infra/lib/buildStamp.ts`). A difference is `build_mismatch`: the socket closes
deliberately and nothing retries. The route's address stays unclaimed and the
document already on screen is left as it was, so a mismatch mid-session keeps its
transcript.

Frames are not applied before that check. The daemon's first frame on a socket
is the queue snapshot, sent before the browser asks anything, so ingestion is
gated (`infra/net/pushGate.ts`): frames are held, then replayed in arrival order
once the builds agree, or dropped when they do not. The gate reports a backlog
deeper than its bound, which replaces the connection instead of applying a
stream whose beginning is already lost. An undecodable frame that arrives while
init is still running is likewise held back rather than closing the socket,
because it may be a symptom of a build this client cannot read; once the builds
agree it is a genuine protocol error and takes the toast path.

`connectionStatus` owns the single wording and the single action. A reload takes
the app the daemon serves, so **booting** a mismatched page reloads by itself
before the reader has seen it act — claimed once per daemon build in
`sessionStorage` (`infra/lib/appUpgrade.ts`), because a reload creates a document
with no memory and a daemon whose served assets are not its own build would
otherwise reload forever. A refused claim is the stuck case: the panel states
that the assets on disk are not the running process's build and names restarting
pi-bridge. **Mid-session** the page does not reload on its own — that would
throw away a turn on screen — so the amber connection control states the
disagreement and its click runs the same reload. `reloadFromDaemon` clears the
service worker's caches first (the shell cache, not the content-hashed
`/assets/*`, would otherwise survive as the offline fallback), refreshes the
worker registration, and suppresses the draft guard's `beforeunload` prompt —
drafts are persisted per address, so the reload loses nothing.

Development is derived from the canonical side: a Daemon carrying the marker
stamp switches the comparison off, which is what keeps the edit loop
(`npm run dev` builds both, unstamped) free of prompts. The app's own stamp never
switches it off, so a dev bundle against a stamped Daemon is reported like any
other disagreement. A packaged build is stamped by `bundle-single.mjs`, which
refuses a development web bundle.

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
states carry the wording. At mount, the local half of boot seeds the document
from the IndexedDB cache in parallel with the first connect, so a cold boot
is the same shape as a reconnect that still holds its document in memory.

### Per-connection modules

`connectionTransport.ts` adapts WebSocket send/receive to the browser-safe
`BridgeTransport` and owns the backoff calculation. `connectionPipeline.ts`
routes each push to its owner and holds no Session state itself:

- Session content — an address-bearing initial sync, a live patch, or a
  terminal close — goes to the browser Session component (`session/`), which
  applies the replica, decides the view, coalesces live operations, publishes
  the document with its revision, and plans the cache writes that publication
  implies (see [The browser Session component](#the-browser-session-component));
- routing removal (a `daemon_info_changed` frame that lost a Project) goes to
  the same component as one `projects_removed` observation;
- listing and daemon frames are applied to the store here: the queue (ordered
  by its revision), the settle occurrence log, the daemon aggregate, and the
  withdrawal notice.

The pipeline handles listing pushes without touching the Document. The queue
arrives as a `queue_changed` snapshot first and then as deltas: one store
write applies the dirty rows, the removals, and the Projects whose cached
history the interval invalidated (host/runtime.md §Queue publication). The store
keeps the queue as one
ordered array derived from those frames, using the comparator shared with the
host, so a delta can never disagree with the order the server published. A
delta whose revision is not exactly one ahead is a lost frame: the pipeline
reports it to its owner (`PipelineOwner.onResyncNeeded`), which replaces the
socket instead of applying a delta to an untrusted base. An invalidated
Project's cached listing is marked **due**, not dropped: its rows stay on screen
and the folder refetches in place, because dropping them blanked the tree for
one round trip on every publication window (a Project whose agents step
invalidates its history once per turn boundary). A page with no rows to keep —
a first load still in flight, or a failure — is dropped so the reveal loads it
again from the first page, and pagination is refused while the page is due or
refreshing, because the cursor describes the ordering the refetch replaces;
history replies and pagination never write the queue.
A `daemon_info_changed` push does not touch the Document: it replaces the
store's Projects, catalogue, and pinned scope in one write, drops the cached
pages and queue rows of a Project that left it, and lets the Session component
decide whether the rendered view survives. A `worker_unavailable`
push (sent first, when a registration withdraws) records the lost Projects and
why, so the Launcher can name them and a close caused by the loss lands on the
launcher rather than a Project home the next frame removes; the record clears
when an aggregate serves those ids again. A `session_closed` push
names an address whose live runtime ended on the
host (a move to Archive or Trash); when it names the rendered Session,
the server has already severed the attachment, so navigation clears to the
Project home through the same boundary a failed open uses — the document on
screen can never progress again, and a later command cannot reach a disposed
runtime. A close of some other Session is ignored: the list pushes cover it.

An address-bearing `replace` or initial-sync `patch` establishes
`activeSessionId`, `currentProjectId`, `currentStem`, the address index entry,
and the route — in ONE store write (`commitObservation`), together with the
document and its revision, so no subscriber can observe a new document under
an old address or the reverse. A normal live patch has no SessionRef: it is
content only, buffered by the Session component and published on its schedule
with the replica's current document and revision.

The address-bearing frame is therefore the synchronization barrier at which
the target session becomes authoritative, and the whole publication at that
barrier is the Session component's. The component drops its buffered
old-session operations before committing the frame (the barrier), then writes
the cache records for the observation it committed — the delta write-through
runs only under the committed session id, so a frame the controller ignored
(superseded or cancelled) persists nothing. A replace repairs the
entire session cache, including deleting stale suffix records, and establishes
the new cache base.

### Session selection

`web/src/infra/session/` is the browser Session component (architecture.md §7):
the one
owner of browser Session selection. Opening a Session, showing a Project home,
leaving to the Launcher, and resolving the `@latest` alias are intents of one
state machine — built on the core reactor primitive — whose state is the
committed view (`current`), **one intent slot** (`intent`), the address whose
late frame must not commit (`superseded`), the committed attachment, and the
cache base. All of it belongs to one controller instance: two instances share no
state, and a test builds one from injected dependencies.

The slot is the single answer to "which intent is current". An intent's
identity is the reactor epoch of the message that admitted it — never reused, so
it needs no counter beside it — and every completion is admitted by one
comparison: its own captured id against the slot's. A newer intent replaces the
slot, which is what makes a superseded completion harmless by construction
rather than by a guard: it does not match, so it settles its caller and mutates
nothing. The alternatives a slot makes unnecessary are gone with it: a second
epoch to compare against, a per-transition cancellation set, and a creation
field that outlived its own supersession. A caller settles once — the reply a
transition carries is idempotent — so the two paths that can reach it (the step
that cancels or supersedes it, and its own late completion) cannot resolve it
twice. The component's
public surface is `session/index.ts` and `session/contract.ts`; the entry wraps
only the controller factory, the candidate promotion, the address projection,
and the contract, and everything else in the directory is private
(`scripts/check-bridge-boundaries.mjs` enforces both the door and the declared
module list). The component is split by mechanism rather than by size: the step
that decides is separate from the value-only effects that await, and the replica
publication schedule, the lazy demand and its retry cadence, and the cache
write-through are instance mechanisms beside the machine, reached by the step
through one narrow runtime surface. No file both decides a view and owns a
schedule, so a change to a cadence cannot reach a selection rule.

The contract keeps three facts apart. The **requested target** is `pending` —
what an operation asked to show (projected from the intent slot), never
mistaken for a view. The **displayed
view** is `view` — the last decision published to the port. The **committed
attachment** is one `attachment` value pairing its `SessionRef` with the
generation of the frame that established it; the two exist only together,
and only once an address-bearing initial sync landed, so an open's
content is provisional until then. A command's promise settles from the step
that owns the decision (confirm, rollback, fallback, supersession), so an
await never resumes before the view it awaited has been published. The result
is a tagged union — `settled`, `failed` carrying the crossing's own
`{ kind, message }` failure, or `superseded` — so a caller cannot read a failure
from a success, treat a supersession as a failure, or receive a re-worded
version of what the host refused.

Observation delivery is typed — the pipeline hands over
`SessionObservation` values (initial sync, live patch, terminal close,
routing removal) through one seam (`navigationObservation`), deciding nothing
itself — and every observation frame carries the attachment generation that
produced it (architecture.md §7). The frame is the only installer of an
attachment, and its generation is the only identity the controller compares
(`holdsAttachment`): a re-assert or `session_closed` naming another generation
never commits or ends the view, same address or not.

The replies name that same attachment
(`core/protocol.md §Attachment generations`), and confirming a commit is one
comparison against it: the
controller keeps no "did my frame arrive" flag. The two orderings therefore
converge. A frame that lands first installs the attachment and the reply then
matches it; a frame that lands after a reply the reply could not confirm
installs the attachment of the address on screen, because the instance holds
none for it and no other frame may. A settled reply naming a generation the
instance never installed is a protocol violation: the view stays a provisional
address with no attachment and no commit is published, because the mirror's
document still belongs to another attachment. A creation's reply selects
nothing at all — a creation stages no view and restores none, so its settlement
only frees the intent slot.

The controller also owns the replica and its publication. The transport has
already applied a frame to `DocumentMirror`; a live patch is buffered (never
applied through the reactor, which decides selection only), and the buffer
belongs to the socket that filled it: a reconnect's mirror is never published
as if the old attachment's operations produced it, and an ending socket's
teardown drops only its own buffer. A buffer is published on an injected
schedule: one store write per animation frame while visible, a
coarse one-second timer while hidden, and synchronously when the batch
touches `/status` (a backgrounded tab's deferred status write would lose the
streaming→idle transition the completion notification reads). A flush
publishes the replica's *current* document and revision together, so
coalescing can never publish an older root. An address-bearing initial sync
is the barrier: it drops the buffer before committing the attachment. The
component also plans the cache writes each publication implies: the delta
against the session's cache base (only under the committed session id) and a
whole-session repair for a replace. A cache failure changes performance, not
correctness; a closed instance publishes nothing and persists nothing.

Every read and write of published state goes through the **view port** — the
component's `SessionViewPort`, implemented by `viewPort.ts` (architecture.md §7).
The port
has one write surface: `publish` takes a `SessionPublication` tagged decision
(`stage`, `seed`, `commit`, `rollback`, `clear`, or `replica`), each carrying
everything its store write needs. A seed installs the address, the durable id,
the document, and `seeded` authority in one write; a commit requires its ref,
document, and revision together. A clear names one destination — the view and
the URL together — and a rollback's attachment carries only its durable id and
generation, because the restored view names the address. A stage's alias stance
and route agree on the form, and its `sessionId` names the durable id the stage
installs — the committed one when the address is unchanged, null when the view
has no identity yet. Dependent setter sequences — stage address, then publish an
id, then paint a document — are no longer expressible, so a subscriber cannot
observe half an observation. The store, the history API, and the address index
are one adapter's mechanics behind it (`createNavigationViewPort`), injectable
through `SessionDeps.port`; the controller's steps never touch them directly.

Selection is written through the port and read from the component's own record,
never back through the port: every publication that changes selection carries it
in full, so the component's record is the decision's output rather than a mirror
of the store, and the store writes exactly what it was told. A controller built
against a page that already shows a Session takes the store's selection over once
(`SessionDeps.initialSelection`); after that only the component writes it, so
there is one writer and no second mutable owner. The port still reads the two
things the component does not author: the document (the replica applies frames)
and the daemon's unavailable Projects. The local-seed race guard, the close
decision, the creation's defensive commit, and the boot-seeding comparison
therefore read their own publication record. A live
flush is the `replica` decision; the pull tick remains its own notification
because it changes no document state.

`sessionApp.ts` is the app's wiring of the component: it holds the current
socket and the production dependencies (the store-backed port, the address
index, the IndexedDB cache, the alias resolver), owns the application
instance, and implements the boot policy (`sessionBootRoute`) and the local
restore. React reaches it through `useConnection` (ownership and boot) and
`useRpc` (selection operations and the committed attachment's commands).
`sessionCommands()` returns the verbs only while the displayed Session is the
committed attachment — no intent in flight, no provisional cache paint, no
missing initial sync — so a command can never address the Session the view is
leaving.

The component never holds the protocol client. It names the connected socket's
wire as `SessionWire`: the replica, the three attachment transitions it owns
(`openSession`, `newSession`, `detach`), one `pull`, and the committed
attachment's verbs, plus the alias lookup as its own value-only dependency.
Everything else the client carries — listings, the queue, repository reads,
dictation, the socket — is not expressible there, and the boundary gate refuses
the Protocol entry and the client's private module, so only the type-only
contract reaches the component. The app supplies the current client, which
satisfies the interface structurally and is one value per socket: a buffered
publication and an in-flight pull are told apart from a successor by that
identity, and a reply may land only while its own socket is still the wire.

The replica surface is derived, not restated: `SessionMirror` is a `Pick` of the
Replication component's `Mirror` port, so its members are the port's filtered to
this component's authority — the document and revision a publication carries,
the attachment generation a pull reply must match, the demand check that keeps
a filled field from being requested again, and the two applications the
component performs for its own decisions (installing a promoted candidate or a
boot seed, and merging pulled values). Applying transport frames stays the
mirror's, so no caller can turn a frame into a publication behind the
component's back.

One authority rule governs the component:

> A step may read and write anything; an effect may only observe and return
> a message.

Effects fetch — the target's cached prefix, the alias target, the open RPC,
the detach RPC — and return their outcome as a completion message that
settles the caller. Every mutation of store, mirror, candidate, cache base,
route, or address happens in a step, where the epoch is available, so an
unordered effect write is unrepresentable rather than guarded against.

An opening transition is two-phase, because seeding must precede the RPC
(the server pushes the initial-sync frame before the RPC reply, and the
candidate or mirror must already hold the cached prefix when that frame
applies):

- The intent message stages the target optimistically (address, and for
  user navigation the route) and admits a value-only prepare effect that
  reads the target's cache records. The `prepared` completion seeds in the
  step: user navigation seeds a candidate document when the records yield a
  cursor and paints the cached prefix into the store (the instant switch:
  the previous conversation is replaced at once, marked `seeded`, with the
  continuation skeleton in place of any wire claim — skipped when the
  committed view is already the target, so a re-navigate cannot downgrade
  the live authoritative document to a cache snapshot); a boot (route-driven,
  reconnect, or alias resolution) seeds the live mirror and store from the
  cache. A superseded transition's prepare
  sends no RPC at all: the server serializes attachment transitions in
  arrival order, so a late RPC from a superseded intent could attach the
  superseded session after the successor's command ran, leaving the
  connection attached to a session the UI no longer shows. Its caller
  settles client-side (superseded — nothing ran, nothing failed), and no
  settlement will arrive for it. An RPC admitted before the supersede runs
  to completion server-side, and its sync and settlement commit nothing. A
  transition cancelled by a terminal close admits no RPC either (the
  runtime it targeted is gone; the caller settled at cancel time, so the
  prepare's own settlement is the no-op its reply makes it).
- The address-bearing initial-sync frame returns as a `sync` message and
  commits the view as one store write (`commitObservation`): address, durable
  id, document, revision, address-index entry, route (the alias view keeps
  the alias URL). A matching delta promotes the candidate and re-bases the
  cache base on its pre-promotion document. A sync for a superseded or
  cancelled intent commits nothing: it fails the one admission test, because
  the slot no longer carries its id or its address.
- The RPC reply returns as an `openSettled` message. It confirms (defensively
  committing the ref the server already pushed), rolls back to the last
  committed view, or lands on the Project home — but only while the
  transition is still the newest intent; a superseded transition settles its
  caller and commits nothing. A navigate's rollback also repaints the
  previous view's document (the mirror's committed root — candidates promote
  only at commit), so the instant-switch paint's snapshot does not survive
  the failed switch.
- The Project-home and Launcher transitions release the server-side
  attachment from the staged intent, not the committed view alone: a pending
  open may already have its RPC on the wire (admitted while it owned the
  view), so the server can be attached — or about to attach — to a session
  the committed view does not name. Reading only `current` left the server
  attached to the open's session while the UI showed the Project
  home; the detach decision reads `pending ?? current`.
- The `/@latest` resolution returns as a completion carrying the epoch of
  the intent that started it, and is checked against the current intent
  before staging anything: a lookup that lands after a newer navigation
  committed is a silent no-op — it cannot re-enter as a fresh intent and
  override the successor, and a stale "nothing to open" answer cannot clear
  a committed view.
- Creating a Session is a navigation-owned transition too (`navigationCreate`):
  it mints an `operationId`, supersedes an open in flight (which settles
  superseded without sending), and sends the `newSession` RPC as an effect.
  The server carries the id onto the transition's initial-sync frame and the
  reply, so the frame commits the created address only while that creation is
  still the slot's intent — a stale or cancelled creation's sync selects
  nothing, and a newer intent blocks the reply's defensive commit. The
  creation leaves the slot at settlement, ready for the next intent. An
  unattributed initial-sync frame (no `operationId`) can no longer select a
  new address at all: it may only re-assert the already-rendered address,
  idempotently. The host's
  `daemon_info_changed` push re-states the daemon's Projects, catalogue, and
  pinned scope (one absolute frame ordered by its daemon-info `revision`); a
  Project that left it is no longer routed, so a tab rendering that Project's
  home or one of its Sessions lands on the launcher — the Project home is the
  address that stopped existing — and an open in flight to it is cancelled
  the way a closed target is, with the committed view (or the launcher, when
  that went too) republished so the store and the route never keep the staged
  address. A close whose Project is unavailable joins the launcher directly for
  the same reason. The host's
  `session_closed` push cancels an open in flight to that address
  (its caller settles, its prepare admits no RPC, its late sync and reply
  commit nothing), removes that address as a rollback target for a
  transition in flight to another session, and lands on the Project home
  when it names the rendered Session.
- `useRpc`'s address operations are thin wrappers over the transition
  messages; `useConnection`'s boot path sends them with boot semantics. The
  cache base is the actor's private state (architecture.md §7): the boot seeding
  and
  the promotion install it, and the pipeline reads and advances it through
  `cacheBaseDocFor`/`advanceCacheBase` — never the box itself.

`sessionBoot.ts` keeps the local half of boot, and it is value-only
(architecture.md §7): `restoreLocalSession` reads the route's remembered
`sessionId`,
loads the cache records and status hint, and returns the seed — the
address, the durable id, and the quiesced document (a cached mid-flight
turn can never progress without the daemon, so streaming, compaction, and
pending steer are cleared) — writing nothing. The seed goes to the view
actor (`navigationLocalSeed`), whose `localSeed` step decides whether the
values become visible behind the store-based race guard that never lets
stale cache overwrite wire data: the guard reads exactly the invariants
navigation maintains — the address is staged before the RPC resolves, and
the durable session id lands only with the initial sync. With no
remembered id, no records, or a failed read there is no seed and the
address stays unclaimed, so the Launcher's down states show while
connecting.

`useAttentionNotifications.ts` (in `app/`) covers the other half of
completion signaling: the attached conversation drives the tab title and the
unread count, while a Session this tab is *not* reading is announced from the
`session_settled` pushes the pipeline files in the store's `settlements` log.
The signal is an occurrence, not a comparison of queue snapshots: the queue is
published at most once per five seconds for execution state (host/runtime.md
§Queue publication), so a
short run may never
appear as running, and the settle therefore arrives as its own frame — sent at
the execution's end, not at a pi turn boundary (which falls after every
assistant step). The frame carries the outcome and this hook owns the policy: a
finished run is announced, a failure in its own words, and an abort is silent
because the reader caused it. The hook
drains the log by sequence, so a notice is announced exactly once, and it stays
silent for the attached Session. Delivery follows what the reader can see. A
visible page raises no per-completion surface: the store files the address in
`unreadCompletions` — per page, in memory, cleared when the page attaches that
Session — and the TopBar badge derives its count and its novelty dot from the
queue and that list, so the announcement is the indicator the user can already
see. A hidden page, where the badge is not on screen, gets one OS notification
per finished Session, posted through `infra/lib/userNotification.ts` with the
Session's
address in `notification.data` and its own tag (`notificationTag`), so
simultaneous completions remain separately clickable. A click returns through
the service worker:
`web/public/sw.js` focuses the open client and posts the address, and
`infra/net/useServiceWorkerSessionOpen.ts` turns that message into the same
`openSession` intent a click in the switcher sends — the worker never writes a
route, and the browser Session component remains the single owner of browser
Session selection. With no client open, the worker opens the address's own route
directly.

`devConsole.ts` hooks browser `console.log`, `console.warn`, and
`console.error` only when daemon information reports development mode. The
hooks are installed once per page and repointed at the current client: a
reconnect re-hooks rather than nests, so each line is relayed exactly once,
through the client that owns the connection — never once per connection the
page ever had, through dead sockets. It relays JSON-safe arguments through
the `console` RPC while preserving the original console call, and restores
the original methods when the connection closes or the app unmounts.

### RPC and candidates

`useRpc` exposes typed wrappers for Session verbs (`prompt` — which carries
the send's model selection; there is no separate model verb — `abort`,
`discardSteer`, rename, and branch navigation),
address operations (`openSession`, `openProject`, `newSession`, `detach`, and
a move), Project/session listing, and Project file completion. Each wrapper's
result is the verb's decoded reply (`core/protocol/replies.ts`), so a wrapper reads its
own fields and never re-asserts a shape; the browser's only reply cast used to
live here. It centralizes failure toasts. `useBranchSelect` is the branch-target selection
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

`asrCredentialsRpc` fetches the dictation credential the daemon holds. It is
store-free and not toasted: the composer disables its microphone and shows the
reason in place, because a daemon that cannot mint a token or register a device
is a capability answer. The credential is prefetched when the composer mounts
(a `getUserMedia` call reached after an RPC await has lost the gesture that
allowed it), and the ASR session itself runs from the page to the endpoint — the
bridge socket carries only the credential.

`dictationPolicy` answers the capability question instead of handling an error:
a plain-HTTP origin outranks everything, a missing connection disables starting
even with a cached credential, and a failed request keeps retrying with backoff
while the control names the failure. A minted token is refreshed shortly before
its advisory expiry, so the page never starts an utterance on a token the daemon
has already rotated. `DraftOwnership` binds one utterance to the draft it began
in: a Session or Project switch moves the ownership before cancelling, and every
later read or write from that utterance is refused, so a delayed result cannot
land at offsets that describe another document. The ASR package supplies the
rest — cancellation ends a pending settlement, the commit's own native edit is
what makes one undo remove the utterance, `onSettled` reports each ending once —
and the hook only decides what to show and when the control may start.

The dictation surface is a toolbar, and the microphone is only its disclosure:
`DictationToggle` carries `aria-expanded`/`aria-controls` and no phase state,
which is why the bridge does not use the ASR package's `bindButton` affordance
(the demo still does). `useDictation` owns the disclosure flag beside the
controller and exposes the toolbar's transport — record, keep, discard — with
the field focused after each press, because the pressed control is replaced or
removed by the phase it causes. `DictationToolbar` is phase-driven: an idle form
with record, and while an utterance runs the phase word, a 1 Hz clock write, the
meter reading `--asr-level`, and the two endings. Neither the clock nor the
level enters React state. The availability reason is a row of the same panel,
not a toast: an unavailable microphone still opens the toolbar and the row
states why. The disclosure flag lives beside the controller and is persisted
(`dictationToolbarPreference`, one `localStorage` key for both surfaces), so
showing the panel is a device preference rather than session state; and the mic
only discloses — recording starts from the toolbar's record control, whose press
is the `getUserMedia` gesture. `useDictation` also keeps the last edit the composer made and what its undo
control would take back — offered only while the field still holds that edit, and
verified again before it writes, so an edit that outran the press leaves the text
alone.

Text polish rides the same hook and the same row, because it is another
operation on the same field and needs the same three guards — `DraftOwnership`,
the edit refusal, and the toolbar. It has no controller: one `textPolish` RPC
sends the whole draft, and the answer is installed as the one region that
differs. `textPolish.ts` owns the parts that are pure — the changed span between
the two texts, the "still installed" check, and the `PolishState` the row reads —
so the rules are testable without a DOM. The undo record is a *replacement*
(`span`, `inserted`, `replaced`) rather than an insertion, which is what lets one
control serve both operations: a transcript inserted into an empty span and a
polish that replaced a region are both undone by writing `replaced` back over
`inserted`, and only after the field still holds `inserted` at that span.
Scope is deliberately the changed region: typing elsewhere does not invalidate
it, and a whole-draft rewrite therefore does not force the user to undo before
carrying on. Polish needs nothing but a connection — the daemon owns the protocol
and the identity, and no secure context is involved — so the control is offered
whenever the composer is connected, and it states every failure in the row
instead of a toast.

A session switch can have old-session patches in flight until the target's
initial sync arrives. The candidate document is the Session controller's
*transition state*: the `prepared` step stages it from the cache records the
prepare effect read (only for the intent that still holds the slot), and
the promoting `sync` step consumes it atomically — `session/candidate.ts`
holds the pure promotion function, keyed by `sessionId`, with no module
state of its own. The old active mirror remains in service until promotion.
The candidate lives in the intent slot, so a newer intent supersedes it by
replacing the slot; a superseded prepare seeds nothing; and settlement
discards it with the intent. This keeps old teardown patches from being
applied to the target session and makes cache write-through compare against
the target seed, not the old Document.

`sessionList.ts` converts a decoded `listSessions` reply into a Project page and
records the address-to-session identity for each row. The first page is ten rows; the
page's compound cursor is retained for load-more requests. A page holds only the
Project's own Sessions, so its rows are the folder's roots and the page size is
what the rail shows.

Spawned rows come from the directory hint instead: an unfolded folder asks for
the attached Session's spawner (`parentStemOf`) and the attached Session itself,
so it can draw the reader's own row and the children under it. Those replies are
stored by `(projectId, spawner stem)` in `agentRows` and marked due when the
queue delta invalidates the Project's history, then refetched in place — the
rows keep drawing until the reply lands; `sessionRows.ts` merges them with
the page and the queue's live rows, deduped queue-first and ordered newest first.
No other directory is ever requested, because no other spawned row is drawn.

`latestSession.ts` resolves the `@latest` target inside the alias's scope: the
most recently active live Session there from the global snapshot, else the most
recent durable Session there (the Project's first `listSessions` row — its own
history, so never a spawned child — or each Project's for the root form), which
the open then activates.

### Lazy pulls

Rendered actions call `enqueuePulls` (`pullQueue.ts`, a forwarder) during
render; the browser Session component's `demandPulls` owns what happens next.
There is no store-side outbox and no drainer for `useConnection` to install:
the component batches declarations into one microtask, deduplicates them
against the replica and the paths it already has in flight (`planPull`), sends
one pull, ingests the values into the mirror, and publishes the new root.
Components never call the `pull` verb directly.

Filled values publish immediately and reset the retry delay to one second.
A field the reply leaves null (or omits) is *still unavailable*: it stays in
the in-flight set, so a render triggered by another field's progress cannot
redeclare it, and it is released only by the backoff bump. A failed request
holds every path it carried the same way, so an intervening render cannot
retry it immediately. The backoff is a one-second doubling delay capped at 30
seconds; the component owns the timer, releases the waiting paths when it
fires, and clears it on close. A mixed or failed batch therefore cannot turn
an unavailable field into a render-cadence retry. Reconnect replace pushes
also bump `pullTick`, so visible lazy fields register again against the
repaired mirror.

A reply is admitted only while it still describes the current view. A
reconnect replaces the global client, so a reply arriving on the old socket
is dropped — the dead client's mirror is not a publication source. A session
switch on the same socket replaces the mirror wholesale, and entry ids are
unique per session, so a reply whose entry ids are gone addressed the previous
session; writing it would auto-create the paths and fabricate those entries
inside the successor document. A reply is also a *read of the moment the
request left*, so it may only fill a field that is still unfetched, in the
entry form it was issued for: a seal replaces the streamed entry under the
same id with persisted content, and a live patch may already have delivered
newer content (streamed appends) than the reply carries. Both are older than
what the mirror holds, and nothing later would repair a value the newer
publication already superseded. Dropped replies schedule no retry: the
revision or patch that superseded them triggered its own re-projection, and
the visible fields re-register on their own.

## Browser Persistence

`storageKey` scopes the remembered password, drafts, Project preferences,
address index, IndexedDB database, build reload marker and shell cache to
the base path. Root deployments use the original names. This prevents key
collisions between deployments sharing an origin. Browser permissions and
access to storage still apply to the entire origin.

`addressIndex.ts` stores a bounded localStorage map from
`(projectId, stem)` to durable `sessionId`. The URL and Session list use the
address, while the core/sync.md cache uses the durable id. A miss is harmless: the
client opens without a cursor and receives a correct full replace.

`entryCache.ts` is the DOM-dependent IndexedDB adapter for the core/sync.md cache.
The core cache policy remains pure. Entries are stored by `[sessionId, ord]`
and status hints by `sessionId`. Delta writes are one transaction; replace
repair deletes and reinserts one Session's records in one transaction. The
adapter falls back to an in-memory cache when IndexedDB is unavailable or
fails. Cache absence, corruption, a failed read, or a failed write changes
performance only; the server Document remains authoritative.

`public/sw.js` is the service worker: the notification vehicle (OS-channel
`showNotification`, which displays while the browser is backgrounded on
mobile) and the offline app shell. Its fetch handler serves navigations
network-first — so a redeploy is picked up immediately, the shell being
`no-cache` — falling back to the last cached shell when the daemon is down,
and serves `assets/*` under its registration scope cache-first (content-hashed,
immutable). Activation and upgrades clear only this deployment's shell
caches. Notification clicks focus a window within the scope or open the
Session under that base path. Everything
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

Installation metadata is part of the same asset surface. The Daemon serves
`public/manifest.webmanifest` with `id`, `start_url` and `scope` set to the
slash-terminated base path and icon URLs under it. An installed window opens
the launcher with `display` set to `standalone`. The manifest
and `/favicon.svg` are served `no-cache` — a renamed app or a changed icon has
to land on an already-installed client — while `/icons/*` are unhashed build
output served with a day of `max-age`. The icons themselves are not committed:
`web/build-icons.ts` holds the pi mark as a 4×4 cell grid plus a `node:zlib`
PNG encoder, and the vite plugin in `web/vite.config.ts` (`iconsPlugin`) emits
`icons/*.png` and `favicon.svg` into the build root and serves them from the
dev server. Brand geometry therefore stays reviewable in code and image
libraries stay out of the dependency graph. The manifest, its icon paths, the
maskable safe circle, and Chromium's required members are asserted in
`test/suite/web-icons.test.ts`; the daemon's MIME and cache behavior for those
paths is asserted in `test/suite/http-serving.test.ts`.

Installability is a secure-context capability: with no TLS on the daemon, only
`http://localhost` (a tunnel) or a reverse proxy yields one, so a plain-HTTP
LAN origin cannot install at all — `SecureContextHint` names installation
among the withheld capabilities. `icons/` is a reserved Project id, because
every top-level name of the build root is an asset path; the daemon rejects a
colliding id at startup.

The switch's cache read is the navigation prepare effect: it loads a target
Session's records and status hint, and the `prepared` step derives the
contiguous prefix cursor and stages the candidate document from them (a
cursor that does not validate means a full replace path).

`useDraftGuard.ts` persists only compose text, not edit drafts or image
payloads. An attached Session uses `s:<sessionId>`; the Project home uses
`p:<projectId>`; the launcher has no draft scope. Restore sets the scope key
before reading storage, and an imperative subscription writes changes to that
key, avoiding stale-scope writes during navigation. A `beforeunload` handler
warns when either compose or edit text is unsent. Browser storage failure
leaves the draft in memory.

## Browser Utilities and URL Model

The Daemon supplies the base path through the shell's `<base>` element.
Vite emits relative asset URLs so a deep link loads the same resources as
the launcher. `basePath.ts` reads the path from `document.baseURI` for the
WebSocket, service worker registration and routing. For a mount at `/pi/`,
the browser connects at `/pi/`, registers `/pi/sw.js` and opens the global
alias at `/pi/@latest`. `routes.ts` strips the prefix before parsing and
adds it once when writing the following routes.

```text
/                         launcher
/@latest                  alias — cross-Project, resolved at boot, never
                          redirected (ADR 13)
/$proj/@latest            alias — that Project's newest Session, same rules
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

Aliases (ADR 13) are segments beginning with `@` — a prefix no Project id may
carry, so the namespaces cannot collide — and their position is their scope:
the root form spans Projects, a Project's last segment resolves inside that
Project. Boot resolves `@latest` to the most recently active live Session in
scope from the global active snapshot already fetched by initialization; when
none is live it falls back to the most recent durable Session in scope (the
Project's first `listSessions` row, or each Project's for the root form) and
opens it, which activates it — only when no Session exists at all does it land
on the scope's home (the Project home, or the launcher for the root form).
While the alias view
holds, navigation suppresses the route write on the initial-sync commit, so
the URL keeps the alias form and the store holds the resolved address. Any explicit navigation (open, Project switch, detach, first prompt)
clears the alias view and commits a real URL; a reload re-resolves, possibly
onto a newer session. The alias never enters the address index or the cache
key. Because the sigil owns its segment, a Session stem may not begin with
`@` at the scoped position.

Other `infra/lib` modules have narrow boundaries:

- `unreadCounter.ts` exposes `UnreadMessageCounter`, which counts newly
  sealed, text-bearing assistant entries by Session identity, rebases on
  attach, and is independent of React. Thinking-only and tool-only entries do
  not count.
- `useMediaQuery.ts` provides reactive `matchMedia` state for responsive
  feature behavior.
- `notificationPermission.ts` caches browser notification permission and
  exposes the user-gesture request path separately from app notification
  policy; an unavailable API or a denial on an insecure origin raises the
  secure-context hint.
- `clipboard.ts` is the one write path for app copy actions: it uses
  `navigator.clipboard` only, and a failure raises the secure-context hint.
  `copyWithExecCommandFallback` is scoped to the guidance dialog, whose copy
  controls must work where `navigator.clipboard` is missing; a hidden-selection
  `execCommand("copy")` carries the text there. Ordinary app copy actions never
  take that path. A success also announces "Copied to clipboard" through a
  visually hidden polite live region on both paths: the Check swap and the
  button's `aria-label` change are invisible to a screen reader, and a label
  change is not announced.
- `secureContext.ts` detects a withheld secure context
  (`window.isSecureContext === false`, i.e. a plain-HTTP intranet origin) and
  builds the browser-detected fix steps: the Firefox pref and bare hostname,
  a Chromium browser's own flags URL and the full origin, or no step for
  WebKit-based/unknown browsers (iOS builds that name Chrome or Firefox are
  normalized to WebKit). `noteSecureContextFailure` opens the shell dialog at
  most once per browser session (`sessionStorage`), never stacks while open,
  and no-ops on a secure origin. It is guidance only — nothing retries or
  routes around the browser's decision, and service-worker registration
  failure stays silent because it has no user gesture.
- `imageResize.ts` validates supported image types, preserves small files,
  and uses browser bitmap/canvas APIs to resize oversized attachments before
  they enter the composer draft.
- `zoom.ts` owns the display scale: the step ladder, the `--ui-scale`
  publication on the document element (consumed by the `--fs-*` tokens in
  `app/index.css`), the `localStorage` device preference, and the touch
  pinch/double-tap handlers installed from `main.tsx`. Geometry that is
  px-measured and text-coupled (the History row pitch and time column) reads it
  through `useZoomScale`.
- `markdown.ts` owns the pure Markdown helpers shared by the renderer and the
  file browser: GitHub-style heading slugs (with duplicate suffixes), image
  source classification (remote/data URLs versus paths resolved against the
  containing Markdown file), and root-relative `/...` candidates from the
  browser root down to the containing directory (topmost first).
- `time.ts` is the one place a time is written: `formatWhen` (the label
  ladder), `formatWhenFull` (the hover/accessible instant), and
  `formatDuration`. `useNow.ts` is the clock behind them — one module-level
  interval per page, running only while something is subscribed, resampled when
  a backgrounded tab becomes visible. The single ladder (relative → clock →
  weekday → date) is normative in the web design doc; session buckets read the
  same classifier, so a heading never contradicts a row's label.

## Reconnect Invariants

Reconnect is a new transport, not a continuation of the old WebSocket. The
old pipeline is frozen before a new one is installed. Initialization refreshes
Project metadata and drops cached sidebar pages; the queue arrives as the new
Connection's snapshot push rather than as an initialization query, so a
reconnect cannot pair a query reply with a delta it already applied. Membership
is daemon-persisted, so a daemon restart during the drop loses no queue
entries. The URL's address is then reopened.

When an address-to-session mapping and cache prefix are available, the client
paints the cached seed immediately and sends the cursor. A valid cursor yields
a delta initial sync; an invalid or absent cursor yields a full replace. Every
replace repairs the cache from the server and removes stale suffixes. The
server's address-bearing initial-sync frame replaces the seed's status and
scoped model data and establishes the current `activeSessionId`.

Session-scoped expand and freeze state is preserved across reconnect because
reconnect does not call `clearCurrentSession`. Initial sync and pull ticks make
visible lazy fields re-register. A live form that seals during or around
reconnect keeps its id, so manual expansion, frozen behavior, and keyboard
focus survive the transition unchanged. A deliberate detach, Project switch, or failed open does clear those
session-scoped values through `clearCurrentSession`.

Offline rendering is that invariant seen from boot: the document is always
last-known-state and always renderable, and a cold boot of a remembered
address is exactly a reconnect that still holds its document — the cache
supplies what memory would have. The service worker completes the picture at
the delivery layer: a reload while the daemon is down loads the cached app
shell, and the local restore renders the session from the IndexedDB cache.
The scope is session-content recovery on a direct open. The launcher,
session listing, alias resolution (`@latest` needs the daemon), and
switching to a different session all require the wire and show their down
states without it; lazy fields of cached entries render unloaded until a
reconnect's initial sync re-registers them.

The correctness order is therefore: the route selects an address; the local
address index selects a possible cache identity; the cache supplies an
optional seed and cursor; the initial sync selects delta or replace; the server
Document and SessionRef become authoritative; and lazy pulls refill fields
that were intentionally omitted from the cache and wire projection.

## Related Decisions

The projection and selector rules are this document; the cache and cursor
contract is [core sync](../core/sync.md); the git-stamp contract is [host git
stamps](../host/git-stamps.md); the domain, wire, and view rules are
[architecture](../architecture.md), [core data model](../core/data-model.md),
and [web design](design.md).

This document is current truth. A change record under `docs/adr/` explains why
a past decision was made; it never owns behavior.
