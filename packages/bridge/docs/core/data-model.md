# Document Data Model

The bridge synchronizes a canonical `Document`, not an event stream. The
Manager owns the canonical value for one Session; a web `DocumentMirror` is a
client replica. The wire representation and RPC envelope are described in
[protocol.md](protocol.md), and cursor-based initial sync and cache projection
are described in [sync.md](sync.md). The vocabulary follows
[the glossary](../glossary.md).

## Document

`Document` has two fields:

```ts
interface Document {
  status: Status;
  entries: Record<string, Entry>;
}
```

A document transition is immutable. `applyEvent` and `reconcile` return a
`Patch`; `applyPatch` applies the ordered operations with structural sharing
and returns a new root. Untouched objects retain their references. A non-empty
patch always changes the root, and applying a patch is atomic from the
client's point of view: the mirror renders only after all operations in the
patch have been applied.

`status` is the current session projection. It contains `leafId`, `name`,
`model` (`ModelRef` with `provider` and `modelId`), `thinkingLevel`,
`isStreaming`, `isCompacting`, `stats`, `contextUsage`, `pendingSteer`, and
`inFlightTools`. `inFlightTools` is the one host-owned live field that is not
part of pi's model and is never persisted: a `toolCallId → elapsedMs` map,
produced by the host from an in-memory start stamp, so a client attaching
mid-run recovers how long a running tool has already run. Absent means no tool
is in flight. Pinned models is not Document state: it is one daemon-global list resolved
from pi's global `enabledModels` and delivered by `getDaemonInfo` and the
`pinned_models_changed` push (ADR 15). Status fields derived from entries are
recomputed by the pure document functions; live model and context state can
also be supplied by the host during reconcile.

The server's document is full fidelity. A client mirror is never authoritative
and is replaced by the next initial-sync snapshot after reconnect or a failed
incremental attach.

## Entries

An `Entry` is the unit of persistence, rendering, and synchronization. Every
variant extends:

```ts
interface EntryBase {
  id: string;
  parentId: string | null;
  timestamp: string;
  ord?: number;
}
```

Committed entries have their durable id, parent, and timestamp. In-flight
(pending) entries are held under the id pi reserved for them (ADR 17) —
identity is stable from the first public event; only the metadata and file
position complete at seal. `ord`, when present, is the zero-based position
in the complete `SessionManager.getEntries()` list. It is assigned at the
seal (the `entry_appended` carries it), never by streaming events, and its
absence is the pending marker. Its sync and cache meaning is specified in
[sync.md](sync.md).

The union has exactly these thirteen variants:

- `MessageEntry`, `kind: "message"`: `role` is `"user"`, `"assistant"`, or
  `"system"`, with `content: Content[]`. Assistant entries can carry
  provider/model, response metadata, usage, stop reason, an error message,
  and pi's recorded generation time (`durationMs`, nullable when pi did not
  record it). A `system` entry is pi's prompt-section diff, not a conversation
  turn: it carries eager `sectionNames`/`removedSectionNames` (for the
  collapsed summary) and the section text in `sections`, which is lazy.
- `ToolResultEntry`, `kind: "tool_result"`: `toolCallId`, `toolName`,
  `content: Content[] | null`, `details: JsonValue | null`, `isError`, and
  pi's recorded execution time (`durationMs`, nullable when pi did not record
  it). The bridge carries these durations verbatim from pi's messages; it
  performs no timing of its own.
- `BashExecutionEntry`, `kind: "bash_execution"`: the user command, eager
  output, nullable `exitCode`, `cancelled`, `truncated`, nullable
  `fullOutputPath`, and `excludeFromContext`.
- `CompactionEntry`, `kind: "compaction"`: `summary`,
  `firstKeptEntryId`, `tokensBefore`, nullable `details`, and `fromHook`.
- `BranchSummaryEntry`, `kind: "branch_summary"`: `fromId`, `summary`,
  nullable `details`, and `fromHook`.
- `ModelChangeEntry`, `kind: "model_change"`: `provider` and `modelId`.
- `ThinkingLevelChangeEntry`, `kind: "thinking_level_change"`:
  `thinkingLevel`.
- `LabelEntry`, `kind: "label"`: `targetId` and an optional `label`.
- `SessionInfoEntry`, `kind: "session_info"`: an optional `name`.
- `CustomEntry`, `kind: "custom"`: `customType` and nullable JSON `data`.
  Extension-owned; the viewmodel renders it as an extension turn unless a
  bridge extension (the git stamp) claims the type.
- `CustomMessageEntry`, `kind: "custom_message"`: `customType`, nullable
  `content`, nullable `details`, and `display`. Rendered only when `display`
  is set.
- `UnknownEntry`, `kind: "unknown"`: `sourceType` and the raw `data` of an
  upstream entry type the projection cannot classify. Rendered as the
  unrecognized fallback so drift stays visible.
- `InternalEntry`, `kind: "internal"`: `sourceType` of a named upstream
  entry type the bridge deliberately does not render (context edits, usage
  records). Named rather than dropped so the silence is explicit.

`Content` is `TextContent`, `ThinkingContent`, `ImageContent`, or
`ToolCallBlock`. Text is eager. Thinking content has nullable `thinking`, and
a tool call has nullable `arguments`; those nulls mean that the value has not
been pulled on that wire path, not that the canonical value is absent. A
system message's `sections` is lazy the same way.

## Events, reconciliation, and seal

`applyEvent(doc, event)` handles the live event phase. It creates pending
entries in `entries`, updates status, and emits ordinary JSON-patch operations
for streamed content. **Pending is `ord === undefined`** — the file position
exists only on sealed entries, under either naming:

- A reserved id (ADR 17): pi reserves the entry id before the first public
  event that bears the message and attaches it (`entryId`) to every
  `message_*` and `tool_execution_*` event for that entry. `applyEvent` holds
  the pending entry under that id from the start, so the seal keeps the id —
  no move, no rename — and entry-level client state survives the seal.
- A provisional name (events without a reserved id, i.e. hand-built
  fixtures until the naming is retired): `pending:message` is the assistant
  message for the current turn, `pending:user:<n>` a one-based ordinal per
  in-flight user message, and `pending:<toolCallId>` the tool result for a
  tool call.

Streaming text and thinking use `append`; partial tool-call arguments use
granular object and array diffs, with `append` for string suffixes. Tool
execution updates replace partial content or details. A leaf change only
targets an entry the document actually holds: system and custom messages are
published append-first (their `entry_appended` follows and moves the leaf),
so pointing the leaf at their reserved id mid-flight would dangle it.

Pi persists ordinary user, assistant, and tool-result messages at
`message_end`. Every append `AgentSession` makes publishes one
`entry_appended` carrying the entry's file `ord`: ordinary and custom
messages, tool results, bash runs, boundary drafts, model and thinking-level
changes, session info, labels, compactions, and branch summaries.
Notifications drain in append order. A batch or an interleaved message event
enqueues before draining, so a listener that appends a child cannot overtake
an older record. Appends made outside `AgentSession` (SDK/TUI session setup)
are still discovered by reconcile.

**The seal is the `entry_appended` for an id the document already holds
pending**: one whole-entry `replace` installs the authoritative durable
record — id, parent, timestamp, `ord`, and the final content layout. The
record is the authority, including a layout an extension removed, replaced,
or reordered at `message_end`; positional keys identify positions, so a
replaced block is replaced, never merged with the streamed value. An
`entry_appended` for an id the document does not hold enters sealed directly
(a silent record, a bash run, a stamp); a duplicate publication of an
already-sealed entry changes nothing.

The host runs `reconcile(doc, piEntries, options)` after
`turn_end` and `agent_settled`, and also after idle-state changes that need
entries appended outside `AgentSession` or status repaired.

`reconcile` walks the complete durable list by index. For an existing sealed
entry it ensures `ord` is correct. For an existing pending entry under a
reserved id whose durable record is in the file (a defensive path —
publication is ordered before any observable boundary) it emits the same
in-place seal as the `entry_appended`. For a durable entry paired with a
*provisional name* (the legacy naming) it emits the atomic rename: `move` to
the durable id, metadata updates, lazy backfill, and the new `ord`. A
discovered earlier hole can assign positions to already-known later entries
in the same patch. Durable entries with no pending counterpart are added
from the file projection. Status leaf, name, model, thinking level, context
usage, and aggregate stats are repaired in the same reconcile result when
needed; the effective stats view keeps every document entry the file does
not hold — the pending set, under either naming.

The host's `turn_end` and `agent_settled` processing applies the event patch,
then the reconcile patch, then notifies settled listeners. This ordering makes
the seal and its status changes visible as complete patch transactions. Idle
`setModel`, `setThinkingLevel`, and `renameSession` publish their entries
live and reconcile status without waiting for another turn; `navigate` changes
`status.leafId` directly so it does not reset a chosen branch position.

Abandonment covers the other outcome (ADR 17). A reservation pi exposed on an
event but never appended — a failed attempt that produced no durable entry, a
tool that never returned a result, a run interrupted outside the prompt
wrapper — is released and published as one ordered `entries_abandoned`
notification before the next attempt's events. `applyEvent` removes those
entries (the ids are the reserved ids the pending entries were held under),
plus any entry parented into them, and restores the leaf to a surviving
ancestor (`abandonEntriesOps`, shared with source-failure invalidation). The
host retains an abandoned id for the attachment lifetime, so a late append or
message for it can never resurrect a phantom entry. Normal chat never emits
abandonment: every reservation a run exposes either appends or is swept at
the run boundary.

Cancellation finalizes state. The host clears the steer queue before awaiting
`session.abort()`, preventing queued steering text from starting a new turn
while abort waits. Pi then persists the assistant and tool-result outcomes as
aborted or error entries; cancellation does not remove a partial entry from
the document. The reply is sent only after the host operation completes, while
its document effects arrive through pushes.

## Lazy values

Laziness is a wire projection and delivery policy, not a property of the
canonical document. `snapshotForWire` strips these fields from every entry:

- `/entries/<id>/content/<i>/thinking`
- `/entries/<id>/content/<i>/arguments`
- `/entries/<id>/content` for a `tool_result`
- `/entries/<id>/details` for a `tool_result`

These are the exact roots in `LAZY_FIELD_PATTERNS`. `isLazyFieldPath` also
recognizes descendants of the object-valued `arguments` and `details` roots,
so a granular patch cannot bypass the subscription check. Text, image data,
tool names and ids, entry metadata, status, and scoped models are eager.

The canonical document holds real lazy values. Wire snapshots and unsubscribed
patches use `null`; `filterPatchForSocket` also sanitizes lazy fields embedded
inside an entry-root or content-block `add`/`replace` value. A connection's
`pull` request returns the current requested values. Pulling a provisional
entry registers a live subscription for later patches on that path; pulling a
committed entry is one-shot because it cannot change. The client mirror
requests only paths still null and merges pull replies through the same
immutable path update mechanism.

Projection normalizes genuinely absent values so null has one meaning: not
pulled. Missing thinking text becomes an empty string in canonical projections,
and missing tool-result details become an empty object. A committed entry is
therefore never canonically left with a lazy null merely because its wire
projection was lazy.

## Bootstrap and reconnect

`initFromEntries` projects the complete durable `SessionEntry[]` into a full
fidelity document and assigns `ord` in file order. Manager bootstrap then
overlays live model, thinking-level, context-usage, and scoped-model values.
No client event replay is required.

When a Connection attaches, the host emits exactly one initial-sync frame
before later live patches. It is a full `replace` or a cursor-aware `patch`,
and both carry the `SessionRef`; the rules are in [sync.md](sync.md). A
Connection clears its lazy subscriptions and resets its compact-wire state on
attach. On reconnect the client seeds, or starts with, its local mirror, then
reissues pulls for visible lazy paths. A full replacement always wins over the
old mirror and current server state wins over cached status hints.

The permanent wire contract is defined by the core types and is shared by the
Node host and the web client. Host routing details belong with the runtime
architecture; web projection details belong with the web architecture.
