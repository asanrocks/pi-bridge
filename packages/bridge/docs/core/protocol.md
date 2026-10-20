# Wire Protocol

The protocol is the contract between `host` and `web`. It is defined in the
browser-safe core types, not inferred independently by either endpoint. The
data carried by the conversation protocol is described by
[data-model.md](data-model.md) and [persistence.md](persistence.md).

## Two channels on one WebSocket

Every client-to-server frame is an `RpcRequest` with an opaque `id` and a
string `verb`. Every server reply carries the same `id`, `ok`, and, on failure,
`error`. A reply may carry verb-specific result fields, but never carries
conversation state. Conversation state is delivered only by server push.

A server push has no `id`. The connection demultiplexes by the presence of
`id`: an id is RPC reply traffic, and no id is push traffic. The client
`BridgeClient` is a typed RPC caller plus a push demux — it holds no document
replica; push listeners own what each frame means (the persistence client is
the conversation-data owner).

## Push frames

| `kind` | Payload and contract |
| --- | --- |
| `selection` | `{ session: SessionRef, selectionId: string \| null }`. The barrier an attachment commits with; sent synchronously at attach, before any persistence frame for that session on the Connection. Conversation data arrives through the persistence protocol, so the barrier carries identity only. |
| `sessions_changed` | `{ projectId, sessions, hasMore, nextCursor? }`, the refreshed first page for one Project. |
| `active_sessions_changed` | `{ sessions }`, the global snapshot of active or streaming Sessions. |
| `pinned_models_changed` | `{ pinnedModels }`, the daemon-global pinned list after a pin or unpin (ADR 15). |
| `persistence` | `{ observeId, session, version, changes }`, one coherent conversation-lifecycle transaction. |
| `payload` | `{ watchId, session, entryId, key?, result?, delta?, terminal? }`, a live payload delivery for one watch; `terminal` marks the slot's final delivery. `result` carries a whole value; `delta` carries a splice on the previous one (see below). |

`SessionRef` is `{ projectId, sessionId, stem }`. `projectId` and `stem` are
the client address; `sessionId` is the durable cache and activation key. A
`SessionAddress` contains only the address pair. `SessionListCursor` is a
separate total-order cursor for Project history pagination and is not a
conversation prefix cursor.

A push is unsolicited. `sessions_changed`, `active_sessions_changed`, and
`pinned_models_changed` go to every socket; the web client updates the
relevant Project page or the global active snapshot.

`persistence` and `payload` pushes belong to a per-connection observation or
watch and are sent only to the Connection that registered it. `version` is the
publisher state a transaction was computed from: a client that has applied a
snapshot at a version at or above it drops the transaction. `changes` are
`ObservationChange`s (`index`, `index_delta`, `metadata`, `pending`,
`availability`, `seal`, `abandoned`, `source_failure`) and are applied in
order. A snapshot and `index` carry the complete index; `index_delta` carries
ordered steps from the previous one, so a streaming revision bump never
repeats the history. `pending` says a pending entry's body advanced without a
visible description change, which is what re-reads its watches. Metadata is
derived at drain time from the canonical Document (streaming state, steer
queue, in-flight anchors, context usage, recoverable turn, leaf), so a
status-only change publishes without touching the index.

Delivery is coalesced on a short window per Activation, so a token burst
produces one transaction rather than one per token. Terminal outcomes
(abandonment, source failure) drain immediately.

A `payload` push with `delta` delivers an incremental value: `{ revision,
base, at, remove, insert, length }`, a splice on the canonical JSON the client
already holds for that slot (`base` is its length; a mismatch drops the
frame). The reconstructed string is exactly the new canonical JSON, so the
client parses an exact value; a change that is not a prefix/suffix edit, or a
new baseline, arrives as a whole `result` instead.

### Conversation verbs

`newSession` requires an `operationId`: the daemon reserves a creation receipt
before creating any activation, returns the admitted `SessionRef`, and does
**not** attach. An equal repeat request joins the original; conflicting input
for the same id fails. `resolveCreation { operationId }` queries the retained
receipt (`admitted`/`rejected`/`pending`, or `null` when absent from this
daemon lifetime — unknown, never rejected).

`selectSession` atomically selects one `(projectId, stem)`: the host prepares
the activation while the current attachment stays live, then commits — unless
the attempt's `cancelSelection` won the race — and answers with a
`SelectionOutcome` (`selected`, `cancelled` with its `stage`, or `stale`). The
committed attach emits the `selection` barrier carrying the attempt's
`selectionId`; that barrier is what a client commits on, never the reply
alone. `cancelSelection` is operation-scoped, idempotent, and never detaches
a newer selection. Attached-session verbs accept an optional `selectionId`; a
command carrying an id that no longer owns the attachment is refused before it
can have any effect. `currentSelection` is Connection-local: it answers with
the attached session, the selection operation that owns the attachment, and
the attempts still preparing — the evidence a client reconciles a lost
selection outcome against.

`fetchSession` resolves or activates a `(projectId, stem)` **for reading**
without attaching: it returns `{ session, metadata, index, version }`, one
coherent snapshot of the complete index at the publisher version. A dormant
session becomes an Activation with no Connections, so normal idle collection
applies; a read never claims live coverage.

`observe` registers lifecycle observation and answers with the same snapshot
shape plus an `observeId`; subsequent `persistence` pushes carry ordered
transactions. `unobserve` releases it. Observation is not an attachment.

`fetchEntries`, `fetchPayload`, and `fetchPayloads` serve the persistence
contracts from the Activation's incremental publisher, so a read reuses cached fingerprints
instead of rehashing history. `fetchEntries` takes entry ids and returns
`EntrySnapshot`s — an index reference (sealed references carry their
`RepresentationFingerprint`/`PrefixFingerprint`; pending references carry a
monotonic revision) plus an `EntryDescription` with layout and kind-specific
metadata, never bodies. `fetchPayload` takes an entry id and an optional
payload key and returns a `PayloadResult` together with the authoritative
`reference` it belongs to, read in the same step. The reference is what a
client validates: a value is cached under the returned sealed representation,
never the requested one, and a superseded pending revision is delivered at its
current revision. `fetchPayloads` answers a whole read set in one reply
(`{ results: [{ entryId, key?, result, reference? }] }`), one resolution and
one round trip for a cold load's eager bodies. All three accept an optional
`session`; with it they are session-scoped, without it they use the attached
session. None subscribes.

`watchPayload` owns live demand for one `(projectId, stem, entryId, key)` slot
and replies with `{ watchId, result, reference, live }`; `live` is true while
the entry is pending, so an `available` result keeps streaming and only a
terminal outcome ends the watch. A sealed watch is a one-shot ending in its
terminal result. `unwatchPayload` releases the demand. Owners of the same slot
on one Connection share a single host watch; the last release cancels it.

## RPC verb contracts

The following are the complete `RpcRequestBody` verbs. All successful replies
have `ok: true`; failures have `ok: false` and an `error` string. Effects on
the conversation, when applicable, arrive as persistence pushes before or
independently of the reply. A reply is therefore acknowledgement or query
data, not a second state channel.

| Verb | Address / binding | Successful reply and effects |
| --- | --- | --- |
| `prompt` | Attached Session | `{ ok: true }` after the prompt call is accepted/completed by the Manager; streaming and settle transactions follow. Optional images are bounded by the host wire limits. Optional `selectionId` must still own the attachment. |
| `abort` | Attached Session | `{ ok: true }` after abort and its finalization; final transactions precede the reply. |
| `discardSteer` | Attached Session | `{ ok: true }`; the queue-clear metadata change is the effect. |
| `setModel` | Attached Session | `{ ok: true }`; the Manager reconciles the model and any silent entry while idle. Invalid models fail. |
| `setModelPinned` | Daemon-global (ADR 15) | `{ ok: true }` after the global `enabledModels` scope is updated and flushed. The new resolved list follows as a `pinned_models_changed` push. |
| `setThinkingLevel` | Attached Session | `{ ok: true }`; status and any silent entry are reconciled. Invalid levels fail. |
| `renameSession` | Attached Session | `{ ok: true }`; the name change (metadata) and Project session-list refresh are pushed. |
| `setLabel` | Attached Session | `{ ok: true }`; a user label is appended as a metadata entry and reconciled into the index. Empty string clears. Rejected while a turn is in flight. |
| `navigate` | Attached Session | `{ ok: true }`; changes the leaf (metadata) and rebuilds the agent branch context. |
| `recoverTurn` | Attached Session | `{ ok: true, action }` where `action` is `"retry"` (silent re-request from a clean boundary) or `"continue"` (branch past the dead turn and send a visible "Continue." relay). Refuses when the tail is not recoverable or a turn is in flight. |
| `selectSession` | Project plus `stem`; operation-scoped | `{ ok: true, outcome }` (see above). The `selection` barrier is pushed before the reply. |
| `cancelSelection` | Operation-scoped | `{ ok: true, outcome }`: `before_commit` prevented the swap, `after_commit` detached the committed target, `stale` names a superseded attempt. |
| `currentSelection` | This Connection | `{ ok: true, session, selectionId, pending }` — the attachment's owner and the attempts still preparing. |
| `newSession` | Project; first prompt text and `operationId` required | `{ ok: true, session: SessionRef }`. Model/thinking choices are applied and the first prompt is admitted **without attaching**; selection is the separate, explicit step. Refused admission leaves no empty live Session. |
| `resolveCreation` | Operation-scoped | `{ ok: true, receipt }`; queries the daemon-lifetime receipt, never resends. |
| `detach` | This Connection | `{ ok: true }`; releases the attachment and returns the client to Project-level navigation. |
| `closeSession` | Project plus `stem` | `{ ok: true }` after the live Activation is disposed. The session file survives; Project and active-session pushes refresh observers. |
| `archiveSession` | Project plus `stem` | `{ ok: true }` after the live Activation (if any) is disposed and the session file is moved under the reserved archive prefix. The file survives but is no longer discovered, and its stem is no longer addressable; Project and active-session pushes refresh observers. Fails when no durable file exists to move. |
| `listSessions` | Project plus optional `SessionListCursor` | `{ ok: true, sessions, hasMore, nextCursor? }`; a paginated history query, no conversation push. |
| `listActiveSessions` | Daemon-global | `{ ok: true, sessions }`; no attachment and no conversation push. |
| `getDaemonInfo` | Daemon-global | `{ ok: true, projects, models, pinnedModels, visibleModels, thinkingLevels, devMode }`; no attachment and no conversation push. `pinnedModels` is the resolved daemon-global pinned list (ADR 15); `visibleModels` is the resolved `provider/modelId` key list of the picker's normal tier. |
| `listFiles` | Project plus `prefix` | `{ ok: true, entries: { path, isDirectory }[] }`; paths resolve against the named Project cwd, so it works without an attachment. |
| `readFile` | Absolute path (ADR 14) | Content of one path at one snapshot state. `state` is a pinned 40/64-hex oid, `"head"`, `"index"` (the staged tree), or `"worktree"`; omitted means `"worktree"`. The reply is discriminated by `kind`: `"file"` (`{ state, path, content, truncated, bytes }`), `"absent"` (`{ state, path }` — a deleted file, a path not in a commit's tree, a directory, an unmerged index entry, or a path outside a repository for a snapshot state), or `"binary"` (`{ state, path, bytes }`, detected from a NUL byte). The path is absolute (`~`-rooted is the one other accepted form, expanded host-side because the client has no HOME); the host finds the containing repository and translates the path to a repository-relative one for `git cat-file blob <rev>:<path>` / `:<path>`. No attachment. |
| `listDirectory` | Absolute path (ADR 14) | One directory's immediate children at one snapshot state: `{ ok: true, path, state, entries: { name, path, isDirectory }[], omitted, absent }`. A missing directory — or a snapshot state for a path outside a repository — is `absent`, not an error. Listing is lazy (one directory per call, never a recursive scan); `.git` is never listed; `omitted` reports entries the host cap left out. No attachment. |
| `gitShow` | Attached Session | `{ ok: true, output, truncated }`; the validated commit is read from the attached Project cwd. |
| `gitBase` | Absolute directory (ADR 14) | The comparison base for reviewing one commit: `{ ok: true, baseline }`, its first parent's oid or — for a root commit — the repository's empty-tree oid (resolved with `git hash-object -t tree --stdin`, never a hardcoded constant). The result is a diff state for `gitDiff`, not a picker value. No attachment. |
| `gitDiff` | Absolute directory (ADR 14) | The diff *directive* between two states (a pinned 40/64-hex oid, `"head"`, `"index"`, or `"worktree"` — `"worktree"` only as `new`) under an absolute directory: `{ ok: true, files, filesOmitted?, untrackedOmitted? }`. `files` carries path, rename source, `status` (from git's raw directive), ±counts, binary, and `untracked`; paths are relative to `directory`, which also scopes the result to that subtree. A worktree-side diff also lists untracked, non-ignored files (without counts, since git's own diff omits them); `filesOmitted` and `untrackedOmitted` report what the host caps left out. No patch text crosses the wire: the renderer fetches each file's content with `readFile` and diffs it client-side. No attachment. |
| `console` | Daemon dev mode | `{ ok: true }`; forwards browser console data only when development mode is enabled. It does not change the conversation. |

The attachment-bound verbs reject with `ok: false` when no Session is
attached. `readFile`, `listDirectory`, `gitBase`, and `gitDiff` are not among
them: they carry absolute paths (ADR 14), so they need no Session to resolve a
base, and a Connection that never selected one can still browse the filesystem
and the repository. Project-addressed verbs validate their `projectId` and,
where applicable, normalize and resolve the `stem` within that Project's
session namespace. `getDaemonInfo`, `listActiveSessions`, `listFiles`, and
`console` are not Session reads.

## Patch operations (manager-internal)

`PatchOp` is JSON Patch's `add`, `remove`, `replace`, and `move`, plus the
bridge operation `append`:

```ts
{ op: "append", path: string, value: string }
```

`append` concatenates its string value to the string at `path`. It is used
for streamed text, thinking, and growing string leaves in partial tool
arguments. All operations in one `Patch` are applied in order as one
transaction. JSON Pointer paths use the standard `~1` and `~0` escaping.

Patches are the Manager's internal change notification over the canonical
Document (the daemon's streaming broadcast and the host tests consume them);
they are not a wire frame. The wire-facing conversation lifecycle is the
persistence publisher's transactions.

## CompactCodec (retained utility)

`CompactCodec` is stateful compaction for consecutive single-`append` patch
frames targeting the same path: the first frame primes the path, subsequent
values are sent as bare JSON strings, and the decoder restores the full
operation. The patch wire path is retired, so the codec is no longer wired
to `Connection` or `BridgeClient`; it is retained in core as a generic
utility (removing it is no goal) with its invariants unit-tested directly.
