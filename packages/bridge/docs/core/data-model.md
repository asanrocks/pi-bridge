# Document Data Model

The bridge derives a canonical `Document`, not an event stream. The Manager
owns the canonical value for one Session; the wire-facing projection is the
persistence protocol ([persistence.md](persistence.md)), whose entry
references, descriptions, and payload slots are derived from this Document.
The wire representation and RPC envelope are described in
[protocol.md](protocol.md). The vocabulary follows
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

The host's document is full fidelity. The web client holds no replica of it:
the conversation controller decodes the persistence protocol's references,
descriptions, and payloads into a read-only Document for the ViewModel, and
re-derives it from the server snapshot after a reconnect.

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
(pending) entries are held under the id pi reserved for them —
identity is stable from the first public event; only the metadata and file
position complete at seal. `ord`, when present, is the zero-based position
in the complete `SessionManager.getEntries()` list. It is assigned at the
seal (the `entry_appended` carries it), never by streaming events, and its
absence is the pending marker. Sealed references carry it into the
persistence index, where the record store's resumable prefix cursor is
derived from it.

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
  performs no timing of its own. Null `content`/`details` here and in the
  block-level fields below mean "not pulled" in a client-side decoded
  projection, never an absent canonical value.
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

- A reserved id: pi reserves the entry id before the first public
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

Abandonment covers the other outcome. A reservation pi exposed on an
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

Laziness is a delivery policy of the persistence protocol, not a property of
the canonical document. The payload slots (`payloadKeysOf` in core) name
exactly these values: thinking text, tool-call arguments, tool-result content
and details, and a system message's section text. Text, image data, tool names
and ids, entry metadata, and status are eager — they travel in descriptions
and metadata.

The canonical document holds real values. A client-side decoded projection
(`buildSessionDocument` with `allowMissingPayloads`) decodes an unfetched
slot as a **typed shell**: the block is present with its type — tool-call
identity comes from the description's linkage — and its body fields (text,
thinking, image data, arguments) are null, never a null array element.
This is the field-level convention every content consumer renders from:
block positions stay stable, block-type-driven rendering works before the
body arrives, and the render layer's demand (the pull queue) loads the slot
that replaces the shell. Demand is a live `watchPayload` while the entry is
pending and a one-shot, cache-first `fetchPayload` once sealed. Projection
normalizes genuinely absent values so null has one meaning: not pulled.

## Bootstrap and reconnect

`initFromEntries` projects the complete durable `SessionEntry[]` into a full
fidelity document and assigns `ord` in file order. Manager bootstrap then
overlays live model, thinking-level, context-usage, and scoped-model values.
No client event replay is required.

When a Connection attaches — only through a committed `selectSession` — the
host emits exactly one `selection` barrier before any persistence frame for
that session on that Connection. Conversation data itself arrives through
`fetchSession`/`observe`: a coherent index snapshot at the publisher version,
then ordered transactions. On reconnect the client restores from local records
first (`restoreSession`), then re-selects the route's session; the server
snapshot always supersedes the cached metadata hint.

The permanent wire contract is defined by the core types and is shared by the
Node host and the web client. Host routing details belong with the runtime
architecture; web projection details belong with the web architecture.
