# Wire Protocol

The protocol is the contract between `host` and `web`. It is defined in the
browser-safe core types, not inferred independently by either endpoint. The
data carried by the protocol is the immutable `Document` described in
[data-model.md](data-model.md); incremental attach and cache behavior are in
[sync.md](sync.md).

The contract is one component, `src/core/protocol/`: the request, reply, and
push envelopes and the daemon and listing values they carry (the type-only
`contract.ts`), the reply decoders (`replies.ts`), transport compaction
(`compact-codec.ts`), and the browser's typed RPC client (`client.ts`). A
consumer that only names envelopes imports `contract.ts`; the entry
(`index.ts`) additionally carries the client and the replica it composes, and
re-exports only its declared modules (`contract`, `limits`, `replies`,
`client`, `compact-codec`, `cache-record`). `pushes.ts` stays private: it
narrows parsed frames for the client, so re-exporting it would turn an internal
helper into a caller's surface. The boundary gate enforces the declaration.
Validation sits at the two edges rather than in the vocabulary: the server's
edge is the Connection's decoder (`host/transport/decode.ts`, described below),
and the browser's edge is `BridgeClient`'s message intake.

The same schemas answer a third ingress that is not a socket: `cache-record.ts`
declares the cache projection's record by narrowing the entry schema (persisted
arm, stripped lazy fields) and decodes IndexedDB rows with it. That keeps the
projection derived from the entry declaration instead of hand-written beside it
([sync.md](sync.md) §Cache projection policy).

## Optional authentication

A Daemon started with `--auth` challenges every browser WebSocket before its
`Connection` exists. The handshake is a small set of plaintext transport
frames, outside `ServerMessage` and never seen by `BridgeClient`:

1. The Daemon sends `{ kind: "auth_challenge" }` as the first frame.
2. The client sends `{ kind: "auth_response", password }`. A mismatch answers
   `{ kind: "auth_failed" }` and leaves the socket open for another attempt.
3. A match answers `{ kind: "auth_ok" }`, then the ordinary protocol starts:
   the Daemon creates the `Connection` and sends the queue snapshot.

No protocol frame is admitted before `auth_ok`; an unauthenticated socket
cannot reach a verb or receive Document state. The password is plaintext, not
a cryptographic protocol: use HTTPS or a trusted tunnel outside localhost. The
static web shell remains unauthenticated, and the Worker registration socket is
not covered. The CLI prints a magic URL with the password in the fragment
(`#auth=<password>`), which browsers do not send in HTTP requests; the client
captures it and strips it with `replaceState`. The traffic log redacts the
password in `auth_response`.

## Two channels on one WebSocket

Every client-to-server frame is an `RpcRequest` with an opaque `id` and a
string `verb`. Every server reply carries the same `id`, `ok`, and, on failure,
`failure`. A reply may carry verb-specific result fields, but never carries
Document state. Document state is delivered only by server push.

**The socket boundary is one decoder** (`host/transport/decode.ts`). A frame
arrives from a page, so nothing about it is known until it is read there: the
decoder selects the verb's payload schema from the Protocol's runtime
declarations and checks the frame against it, and produces either the protocol's
own type (`RpcRequestFor<"itsVerb">`) or a refusal in the protocol's error words
(`Missing `x``, `Invalid `x``). A handler therefore receives a value it may use,
and the check is stated once — in the schema — instead of being re-implemented
per handler; the handler table has no shape checks and the dispatcher has no
assertion between the wire and a handler.

Three outcomes, and what each is for:

- **Admitted**: the decoded message runs. It is the declared shape exactly — a
  property the protocol does not name is a refusal, not a field quietly
  dropped — so a handler can rely on its message, and a client that sends a
  field this daemon does not know hears about it instead of being ignored. The
  value is checked, not rebuilt: the schema is what says an `ImageContent`
  carries `type: "image"`, and a frame that omits it is refused.
- **Refused** (`{ id, ok: false, failure }`): the frame named a request the
  protocol does not admit — an unknown verb, a missing required field, a value
  of the wrong type, an undeclared property, or a limit the wire enforces. The
  reply carries the request's `id`, so the client correlates it like any other
  failure. The first failure reported is the earliest declared field (see
  *Runtime schemas*).
- **Discarded**: the frame named no request at all — not JSON, not an object,
  or no non-empty string `id`. There is nothing to correlate an answer with, so
  the Connection logs it and sends nothing.

Validation precedes state. A malformed `prompt` on an unattached Connection is
refused as malformed (`Missing `text``), not as unattached (`no session
attached`): the frame is untrustworthy before it is addressable, and a client
that fixes its payload should not have to guess which of two problems it would
be told about next. The one state-dependent refusal left in a handler is
`console`'s `--dev` requirement, which asks what the daemon is rather than what
the frame is.

### Refusals

A refusal is one value, declared in `core/protocol/failure.ts` and carried by
both crossings: this socket (`RpcFailureReplySchema`) and the Daemon↔Worker
socket (`WorkerReplySchema`, `host/worker/worker-protocol.ts`). It is
`{ kind, message }`: a kind a caller branches on, and the words a human reads.
The kind is closed, and each member exists because one site decides it and one
caller acts on it differently:

| Kind | Decided by | What a reader does differently |
| --- | --- | --- |
| `unknown_project` | the Daemon's routing table, or the Worker's listings, resolving a Project id (`Unknown project: <id>`) | the Project is gone: land on the launcher instead of a home that cannot exist ([architecture](../architecture.md) §2) |
| `unknown_session` | a stale target or address (an Activation that ended, a Connection with no attachment) | nothing will ever answer this target; stop addressing it |
| `unavailable` | the serving half cannot answer at all (link lost, process stopping, observation released) | retry, or wait for a registration |
| `invalid` | a socket decoder, or a value no host could serve (a path, a repository state) | the sender is wrong; the same request cannot succeed |
| `internal` | nowhere, by default | the host failed; the message is its own words |

A decision site throws `FailureError` with the kind it chose, and the boundary
that turns a throw into a reply calls `failureOf` exactly once
(`host/transport/connection.ts`, `host/worker/worker-server.ts`). A throw that
names no kind is `internal` with its message intact: pi's own refusals
(`Cannot navigate while a turn is in flight`) are facts about a runtime, not a
bridge vocabulary a client should branch on. A sixth kind arrives only with the
caller that branches on it.

The `failure` field is optional on the wire and required in the value a decoder
hands back (`RpcFailureReply`): a refusal correlated to a pending call must
settle that call, so a refusal that states nothing is `internal` rather than a
frame the client fails to decode. The decoders apply that default in one place
each (`core/protocol/replies.ts`, `host/worker/worker-client.ts`). A *push*
states a failure it always owns, because it has no caller waiting on it: losing
one degrades to the link close that follows it. A peer from another build is a
different question — the kind it does not share is the build check's report,
which is the page's signal to reload, not a second vocabulary this socket has to
understand.

A server push has no `id`. The connection demultiplexes by the presence of
`id`: an id is RPC reply traffic, and no id is push traffic. The protocol owns
the push-kind table (`core/protocol/pushes.ts`), exhaustive over
`ServerPushMessage`, so a declared kind is recognized without a second
hand-written set and a new kind fails to compile until it is named. A recognized
kind is not an admission: `BridgeClient` checks the frame against
`ServerPushMessageSchema` before the mirror applies it or a listener sees it, and
a violated frame is a protocol violation (`malformed session_closed push`) that
reaches neither. The client `BridgeClient` applies `replace` and `patch` pushes
to its `DocumentMirror`, while exposing all pushes to the web store.

Correlation precedes transmission: the client installs an RPC's pending record
before the request leaves, because a transport may deliver a reply inside
`send` (an in-process link) or fail synchronously (a closed socket). A reply
with no pending record is dropped, and a throwing `send` removes the record
and rejects exactly once, so a failed request leaves nothing pending.

## Push frames

| `kind` | Payload and contract |
| --- | --- |
| `replace` | `{ session: SessionRef, document: Document, generation, operationId? }`. Always an initial sync. It replaces the mirror wholesale. `operationId` is present only when the frame was emitted by a `newSession` transition: the operation id of that creation. |
| `patch` | `{ ops: PatchOp[], session?: SessionRef, generation, operationId? }`. A live patch has no `session`; a cursor-aware initial-sync patch has one. `operationId` is present only on a creation's initial-sync patch. |
| `queue_changed` | Either a **snapshot** (`{ mode: "snapshot", revision, sessions }`) or a **delta** (`{ mode: "delta", revision, upsert, remove, invalidateHistory }`). The snapshot is a Connection's first queue frame: every Inbox and Later Session, ordered Inbox → Later, each group by placement stamp descending (the instant of the transition that placed the row, so a running turn cannot reorder the queue). A delta carries the complete changed rows, the addresses that left the queue, and the Projects whose cached history may be stale. Membership is the stored location, never runtime retention. |
| `session_settled` | `{ session, outcome, name? }`. One execution settled — the execution, not a pi turn: a turn boundary falls after every assistant step, so a tool-using turn has several and none is a settle. `outcome` is `completed`, `aborted` (a Stop gesture, or a disposal that finalizes a turn), or `error`. An occurrence, not a sampled state: it is delivered immediately, independently of queue publication, so a run shorter than the publication interval still announces itself, and it is reported for every execution — the outcome is a fact no listing row carries, and what to do with it is the client's policy, never the host's. |
| `daemon_info_changed` | `{ revision, projects, models, pinnedModels, visibleModels, thinkingLevels }`: the Daemon's whole mutable aggregate after a Worker registration joined or was withdrawn, or the pinned scope was replaced by a pin or unpin (ADR 15). Absolute, never a delta — a registration moves once per process, so there is nothing to save and no merge rule to get wrong. `revision` is daemon-info local (never compared with the queue's) and monotone across the `getDaemonInfo` baseline and every push: a reply that crossed a newer push loses by it, and a client drops any frame at or below the revision it holds. A Project that left the aggregate is no longer routed, so a tab rendering its home or one of its Sessions lands on the launcher. |
| `session_closed` | `{ projectId, stem, generation }`. The live runtime behind that address ended (the Session was moved to Archive or Trash). Every Connection attached to it is detached before the frame is sent, so a session command that arrives afterwards fails with `no session attached`; a client rendering that Session lands on its Project home. |

`replace` always carries a `SessionRef`. A `patch` carries a `SessionRef` only
when it is the initial-sync delta selected by cursor validation. A live patch
is attached to the already selected session and has no address. The initial
sync is emitted before later live patches on that Connection.

A creation's initial sync carries the `newSession` request's `operationId`:
the Connection passes the id to the attach, and the frame sink that attach
created stamps the one address-bearing frame it emits with it — the attribution
belongs to that acquisition, not to the Connection, so no later transition's
frames can be attributed to a creation. The id also appears in the reply. It
names the *operation*, not the resulting Session — the address does not exist
until the server allocates the file — so a client's selection owner can admit
the frame only while the intent that sent the request still owns the view.
Frames without an `operationId` (opens, re-attaches, reconnects) select nothing
on their own: the client admits them only as re-assertions of the rendered
address or through an in-flight transition it owns.

`SessionRef` is `{ projectId, sessionId, stem }`. `projectId` and `stem` are
the client address; `sessionId` is the durable cache and activation key. A
`SessionAddress` contains only the address pair. `SessionListCursor` is a
separate total-order cursor for Project history pagination and is not a
Document prefix cursor.

### Attachment generations

Every observation frame — a replace, a patch (live or initial sync), a
`session_closed`, and a `pull` reply — carries a required `generation`: the attachment that produced it, one mint
per attach on its Connection. Ownership on the wire is not optional: a
frame without a generation is a protocol violation and is dropped. An
address-bearing frame (a replace, a cursor-aware initial-sync patch)
establishes the client mirror's generation; a live frame that does not
match the established one is dropped before the mirror — same address or
not, a frame from an older attachment cannot touch the successor's state,
and a mirror with no established generation holds no observation and admits
no live frame. A `pull` reply carries the generation current when its
request was admitted, so a reply that lands after a reattach is dropped
instead of filling the successor with the old observation's values. The
mirror takes this decision once (`Mirror.applyFrame`, and `admitsGeneration`
for a pull reply), so the transport that received a frame holds no admission
rule of its own (`core/sync.md §The Mirror`).

The two attachment replies — `openSession` and `newSession` — name the same
attachment: each carries the `generation` the attach minted, which is the value
every frame of that attach carries. One attachment, one identity: the reply and
the frame are not two events whose order a client infers, and the initial-sync
frame is emitted before the reply that reports it. A client therefore confirms a
commit by comparing the reply's generation with the one its frame installed
(`web/architecture.md §Session selection`); a reply naming a generation it never
installed is a violation, and it claims no attachment. The other direction
needs no assumption either: a frame that arrives after the reply it belongs to
installs the attachment of the address on screen, because no other attachment
is held for it.

A push is unsolicited. `queue_changed`, `session_settled`,
`daemon_info_changed`, `worker_unavailable`, and `session_closed` do not alter
the Document mirror. Every listing row (`queue_changed`, `listSessions`,
`listQueue`) carries the Session's durable `location`
(`inbox | later | archive`, `archive` by default) and never an execution
fact — streaming is Document state, not a listing field.

A row also carries an optional `activity` — the execution's own report, on a
running row only: `{ kind: "tool", name, startedAt }`, `{ kind: "responding" }`,
or `{ kind: "compacting" }`. `startedAt` is the instant the current phase
began, computed at emission, so the client rebases the elapsed time onto its
own clock exactly as it does for `status.inFlightTools`. Its presence *is* the
row's running fact: the field is absent on a dormant row (no runtime, nothing
executing), so absence is the truthful answer rather than stale state, and no
second boolean repeats it. `location` remains the authority for where the
Session belongs. The connection sends queue deltas to every socket; the web
client applies one frame atomically, and a `session_closed` for the rendered
Session ends that view without touching the mirror.

A row carries three clock instants, all derived from the stored entries and so
identical after a reload, a reconnect, or in a second tab. `lastActivityAt` is
the latest entry of any kind: the ordering value `@latest` resolves to and the
archived-history sort read. The two role clocks are what a row's time slot
reads: `lastUserActivity` (the latest user message) is the run clock a running
row counts from — every fresher entry is the agent's own work, so counting
from one would pin the label at "just now" for the whole run — and
`lastAgentActivity` (the latest assistant message) is the recency clock of a
row that is not running. A steer is a user message too, so it restarts the run
clock: the entry stream cannot tell a steer from a fresh prompt, and both are
the human speaking.

A row's status text is a fourth derived value, `lastAgentText`: the newest
assistant message's first text block, else its first thinking block (a
thinking-only step is still the agent speaking), clamped to one line of display
text — like every preview field, Markdown markers are stripped, because a rail
label is a label and not a rendered document.
It is the agent's own words only — `lastMessageText` stays user-or-assistant —
so a running row can never label itself with the human's prompt. Because that
text moves on streamed tokens, the actor coalesces the rebuild to one per
execution-state publish interval rather than one per token: the status line is a
snapshot of the run, and it can trail the live text by up to two intervals (the
actor's rebuild, then the Daemon's publication floor).

### Queue delivery

Only the queue is synchronized. A Session is in it because the user placed it
in the Inbox or Later; Archive is browsed through paginated queries, whose
correctness is repaired by invalidation rather than by continuous sync.

- **Snapshot first.** A Connection's first queue frame is the `snapshot` of
the *last published* queue with its `revision`. Capturing it, enqueueing it,
and letting later deltas reach that Connection happen in one synchronous step
at the Daemon, so no publication can land between the baseline and the stream.
- **One revision per publication.** The Daemon increments `revision` exactly
once per nonempty delta and never reuses it. A client applies only
`current + 1`; a delta that arrives before initialization, or that skips a
revision, is a consistency failure and the client replaces the connection for
a fresh snapshot. A snapshot does not increment the revision, and a new
Connection starts a new revision domain.
- **At most one delta per five seconds for execution state.** Triggers update
the Daemon's latest state; publication diffs it against the published state
when the interval allows. Jobs inside one interval coalesce into a single
delta carrying each changed row's complete value. Intermediate tool phases,
and a row added and removed inside the interval, may never appear. An empty
publication sends nothing and does not restart the cooldown.
- **A user's own gesture publishes at a short floor.** A placement, a Trash, or
an admitted message is a decision someone just made, and the row must move on
screen for it; waiting out the interval made parking a Session take up to five
seconds. The Worker tags such a change (`origin: "user"`) and the Daemon
publishes it after a 150 ms floor instead of the interval, so a repeated click
still coalesces into one frame. Execution state keeps the interval, which is
what bounds the traffic.
- **Settles are events.** Because the delta is a sample, a run shorter
than the interval would be invisible. `session_settled` is sent
immediately when an execution ends, with its outcome, and it is never
derived from two queue samples, nor from a turn boundary: pi ends a turn after
every assistant step (a tool-using turn has several), and only the execution's
own end is a completion. A user-requested end — Stop, Archive, Trash, an
explicit close — is not a completion either. A reconnect snapshot does not
replay completions.
- **History is invalidated, never pushed.** `invalidateHistory` names the
Projects whose cached history a publication's triggers touched (settlement,
rename, creation, Trash, placement). The client drops those cached pages and
refetches what it displays; a history query reply never updates queue rows and
never advances the queue revision.

## RPC verb contracts

The following are the complete `RpcRequestBody` verbs. All successful replies
have `ok: true`; failures have `ok: false` and a `failure`.

The verb list is stated once, as data: `requestSchemas` and `replySchemas` in
`wire-verbs.ts` are the payload and reply schema of every verb, each keyed by the
verb, and the request union, the reply map, and every verb's payload and reply
type are `Static` of them. `RpcVerbDrift` is the residue: the transport's handler
table intersects it with `Record<RpcVerbDrift, never>`, so a request without a
reply entry or a reply entry without a request demands a property of type
`never` and fails to compile instead of drifting. The table is typed by
`RpcHandlerVerb` (the verbs minus the
three attachment transitions), so a verb with no handler does not compile and a
handler for a verb outside the protocol is an excess property. A handler reads
`RpcRequestFor<"itsVerb">` — the payload this section describes, not a generic
result bag — and answers through a `VerbContext` of the same verb, whose `send`
accepts only `RpcReplyFor<"itsVerb">`. The dispatcher's switch narrows the
admitted message to one verb per arm, so the handler for that verb is the one
that runs and its payload type is the message being passed; adding a verb
without a case is a compile error. Effects on
the Document, when applicable, arrive as pushes before or independently of
the reply. A reply is therefore acknowledgement or query data, not a second
state channel.

The eight attachment-bound verbs (`prompt`, `abort`, `discardSteer`, `compact`,
`renameSession`, `setLabel`, `navigate`, `recoverTurn`) are declared once for
every placement in `core/command-spec.ts` (ADR 26): each verb's argument tuple
and awaited result, with the argument *types* indexed from the request payloads
described below, so a payload field change propagates instead of being restated
in four places. The placement surfaces derive from it rather than transcribing
it — the runtime's commands, the Worker's target-addressed contract, and the
browser's attachment-bound commands, whose result is the wire reply outcome
because that side learns of failure from the reply rather than from a rejected
promise. The wire client's methods take the same argument tuples. Adding a verb
to the specification is therefore a compile error at every surface that owes an
implementation, while `RpcVerbDrift` still decides the wire half.

Every attached-session verb captures the Session target it addresses at
handler entry, before any await: a transition that completes while the
command runs cannot retarget it, so the command executes against — and its
reply reports on — the session that was attached when the request arrived,
even if a switch has since moved the Connection elsewhere. Mutations
(`compact`, `renameSession`, `setLabel`, `navigate`)
enter the session's serialized mutation line; turns, aborts, and reads run
immediately but tracked (see [host runtime](../host/runtime.md)).

Every verb has one reply type, shared by the handler that builds it and the
client that consumes it: `RpcReplyMap` names it, and `BridgeClient` answers
each verb with `RpcReplyOutcomeFor<"thatVerb">` — the declared success shape or
the refusal the host stated. `core/protocol/replies.ts` is the browser's one reply
decoder: it unwraps a refusal and otherwise checks the frame against that verb's
reply schema, so no call site re-reads a generic bag or re-asserts a shape, and a
field the protocol does not declare is a violation rather than a field quietly
dropped. Record-shaped replies are covered by the same schema, at the same depth
as their scalars — a listing row's location, clocks, and activity line, a
catalogue entry's identity and level list, a diff row's status and counts —
because a view keys on exactly those. What stays in the decoder is what a schema
cannot state: a creation reply's operation id must be non-empty, a refused pull
surfaces the host's own words, a snapshot must name one of its three kinds, and a
credential must be a device or a token. A success outside its contract is a bug
in this repository (both sides ship together) and throws into the caller's
failure path, naming the path that failed (`listSessions reply carried a
malformed sessions[0].messageCount`). `RpcReply` survives only as the envelope
the decoder receives, and as the loose form the wire carries; the client's own
message intake checks that envelope against `ReplyEnvelopeSchema` and reports
anything else as a protocol violation rather than handing a caller a frame it
cannot read.

| Verb | Address / binding | Successful reply and effects |
| --- | --- | --- |
| `prompt` | Attached Session | `{ ok: true }` once pi's preflight admitted the prompt — the message is queued or the turn started, and streaming and settle patches follow. The reply never waits for the turn (ADR 12 Reply semantics), so a client is free to disconnect while the turn runs. Optional images are bounded by the host wire limits. Optional `model` and `thinkingLevel` carries are the stateless client API's selection: applied to pi's session before the turn (a differing model is recorded as a `model_change`; pi re-derives the level for a model switch unless a level is carried, and clamps a carried level to the model's supported levels). Applied only while idle — a queued steer keeps the running model. An omitted carry leaves the session's current selection (the last applied one) in force; that selection is also what unattended runs (recovery, compaction) use. A malformed `model`, and a `thinkingLevel` naming a level outside the set `getDaemonInfo` reports, are refused before anything is applied; an unknown model fails the prompt. |
| `abort` | Attached Session | `{ ok: true }` after abort and its finalization; final document patches precede the reply. |
| `discardSteer` | Attached Session | `{ ok: true }`; the queue-clear `status.pendingSteer` patch is the effect. |
| `compact` | Attached Session | Completion-style, unlike `prompt`: `{ ok: true, tokensBefore, estimatedTokensAfter? }` after pi's manual `compact()` appended the summary (the `/compact [instructions]` equivalent). `customInstructions` (bounded by `MAX_COMPACT_INSTRUCTIONS`, trimmed, empty treated as absent) focuses the summary. The run is described by `status.isCompacting` patches; the `CompactionEntry` arrives as an entry patch and `status.contextUsage` is recomputed for it: pi reports the window unknown until an assistant responds after the boundary, so the host publishes the projection estimate (the same number the reply's `estimatedTokensAfter` carries) and the next settled response replaces it with measured usage. Refused while a turn is running (pi's manual compaction aborts the run first), while a compaction is running, or when pi refuses (`Nothing to compact`, `Already compacted`); a Stop cancels it and the verb replies `ok: false` with `Compaction cancelled`. Serialized on the mutation line, so it cannot interleave with `navigate`/`setLabel` or a second `compact`. |
| `setPinnedModels` | Daemon-global (ADR 20) | `{ ok: true }` after the global `enabledModels` scope is replaced with the request's ordered list and flushed. The reply is acknowledgement only: the *resulting* resolved list follows in a `daemon_info_changed` push, because the host filters entries the catalogue cannot resolve and keeps the first occurrence of a duplicate identity — a replacement is a proposal, the push is the verdict. Position is meaning (the head is a fresh Session's default model, the order is the cycle order) and an entry's thinking level round-trips verbatim. A malformed entry, a level outside the set `getDaemonInfo` reports, or more than the wire cap is refused before the scope is touched. |
| `renameSession` | Attached Session | `{ ok: true }`; the name change arrives as a queue row update, and the Project's cached history is invalidated. |
| `navigate` | Attached Session | `{ ok: true }`; changes `status.leafId` and rebuilds the agent branch context. |
| `pull` | Attached Session and its observation's demand | `{ ok: true, values: { entryId, fieldPath, value }[], generation }`. Provisional paths become the observation's live demand; committed paths are one-shot. `generation` is the attachment generation current when the request was admitted (see *Attachment generations*), so a reply that lands after a reattach is dropped. |
| `openSession` | Project plus `stem`; reattaches this Connection | `OpenSessionReply`: `{ ok: true, session: SessionRef, generation }`, the address the Connection attached to and the generation of that attachment; an open creates nothing, so it carries no operation id. The initial `replace` or cursor patch is pushed before the reply, and carries the same `generation`. An optional `PrefixCursor` selects the delta path. |
| `newSession` | Project; first prompt text and an `operationId` are required | `NewSessionReply`: `{ ok: true, session: SessionRef, generation, operationId }` — the id is required, because the client's selection owner matches the creation's initial sync on it, and `generation` names the attachment both the reply and that frame belong to. Model/thinking choices are applied and the first prompt is admitted before attach (a `model` pick without a level resolves one as a fresh session on that model — see `ProjectInfo.defaultThinkingLevel`); initial sync carries the in-flight turn and the operation id. Refused admission leaves no empty live Session. A missing `operationId` is refused — an unattributed creation cannot be admitted by a selection owner. |
| `detach` | This Connection | `{ ok: true }`; releases the attachment and returns the client to Project-level navigation. |
| `trashSession` | Project plus `stem` | `{ ok: true }` after the live Activation (if any) is disposed and the session file is moved under the reserved trash prefix; the session's location record is dropped. The file survives but is no longer discovered, and its stem is no longer addressable; the queue delta and the Project's history invalidation reach observers. Attached Connections are detached and receive a `session_closed` push. Fails when no durable file exists to move. |
| `listSessions` | Project plus optional `SessionListCursor`, and an optional `parentStem` directory hint | `{ ok: true, sessions, hasMore, nextCursor? }`; a paginated history query over the Project's own directory, no Document push. With `parentStem` it reads that one directory — a spawner's direct children — whole and unpaged (`hasMore: false`, no cursor); a spawned Session is never in a page. |
| `listQueue` | Daemon-global | `{ ok: true, sessions }`; the queue: Inbox and Later Sessions, ordered Inbox → Later, then placement stamp descending. A query — the browser's live queue comes from pushes, and this reply never overwrites it. No attachment and no Document push. |
| `setSessionLocation` | Project plus `stem` and a `location` of `inbox`, `later`, or `archive` | `{ ok: true }` after the placement is durable. Inbox and Later never touch execution; Archive also ends the runtime, so its attached Connections are detached and receive a `session_closed` push as with `trashSession`. Legal on a dormant Session; a stem with no session at all is an error. The change arrives in the next queue delta, together with the Project's history invalidation. |
| `getDaemonInfo` | Daemon-global | `{ ok: true, revision, projects, models, pinnedModels, visibleModels, thinkingLevels, devMode }`; no attachment and no Document push. The aggregate half is the baseline for the `daemon_info_changed` push — one read, one revision minted at read start — so a registration that lands between the read and this frame is ordered rather than guessed at. `pinnedModels` is the resolved daemon-global pinned list (not Document state, ADR 15); `visibleModels` is the resolved `provider/modelId` key list of the picker's normal tier. |
| `asrCredentials` | Daemon-global | `{ ok: true, auth }` where `auth` is `{ kind: "device", deviceId }` or `{ kind: "token", token, expiresAt }`. The daemon mints or registers it because a page can neither mint a SAMI token nor register a device; a secret access key never crosses the wire. No attachment, no Document push: the ASR session itself runs from the browser to the endpoint. Failure is an ordinary `ok: false` and is retried on the next request. |
| `textPolish` | Daemon-global | `{ ok: true, text }` after the daemon rewrote the request's whole `text` through the upstream polish service. Only the draft crosses this socket: the protocol's keys and signatures were never the page's. The reply is the text to show instead, which equals the request's text when there was nothing to arrange. A failure is an ordinary `ok: false` whose `error` is written for the composer's row (unavailable, too long, timed out). Requests are serialized daemon-side. No attachment, no Document push. |
| `listFiles` | Project plus `prefix` | `{ ok: true, entries: { path, isDirectory }[] }`; paths resolve against the named Project cwd, so it works without an attachment. |
| `readFile` | Absolute path (ADR 14) | Content of one path at one snapshot state. `state` is a pinned 40/64-hex oid, `"head"`, `"index"` (the staged tree), or `"worktree"`; omitted means `"worktree"`. The reply is discriminated by `kind`: `"file"` (`{ state, path, content, truncated, bytes }`), `"absent"` (`{ state, path }` — a deleted file, a path not in a commit's tree, a directory, an unmerged index entry, or a path outside a repository for a snapshot state), or `"binary"` (`{ state, path, bytes, content?, mimeType? }`, detected from a NUL byte). Without an encoding option the binary variant carries no payload; `encoding: "base64"` asks for a bounded known image, returned as base64 `content` plus `mimeType` (an unsupported or over-cap file keeps the binary value without the payload). The path is absolute (`~`-rooted is the one other accepted form, expanded host-side because the client has no HOME); the host finds the containing repository and translates the path to a repository-relative one for `git cat-file blob <rev>:<path>` / `:<path>`. No attachment. |
| `listDirectory` | Absolute path (ADR 14) | One directory's immediate children at one snapshot state: `{ ok: true, path, state, entries: { name, path, isDirectory }[], omitted, absent }`. A missing directory — or a snapshot state for a path outside a repository — is `absent`, not an error. Listing is lazy (one directory per call, never a recursive scan); `.git` is never listed; `omitted` reports entries the host cap left out. No attachment. |
| `gitShow` | Attached Session | `{ ok: true, output, truncated }`; the validated commit is read from the attached Project cwd. |
| `gitBase` | Absolute directory (ADR 14) | The comparison base for reviewing one commit: `{ ok: true, baseline }`, its first parent's oid or — for a root commit — the repository's empty-tree oid (resolved with `git hash-object -t tree --stdin`, never a hardcoded constant). The result is a diff state for `gitDiff`, not a picker value. No attachment. |
| `gitDiff` | Absolute directory (ADR 14) | The diff *directive* between two states (a pinned 40/64-hex oid, `"head"`, `"index"`, or `"worktree"` — `"worktree"` only as `new`) under an absolute directory: `{ ok: true, files, head, filesOmitted?, untrackedOmitted? }`. `files` carries path, rename source, `status` (from git's raw directive), ±counts, binary, and `untracked`; paths are relative to `directory`, which also scopes the result to that subtree. `head` is the repository's HEAD at query time — `{ oid, branch }`, where `branch` is null for a detached HEAD — or null for an unborn HEAD; it is what lets the header name the ref the worktree sits on while the pair's ends stay symbolic. A worktree-side diff also lists untracked, non-ignored files; git's own diff omits them, so the host counts their added lines itself (a file past the read cap carries 0 and renders as `new`); `filesOmitted` and `untrackedOmitted` report what the host caps left out. No patch text crosses the wire: the renderer fetches each file's content with `readFile` and diffs it client-side. No attachment. |
| `gitHistory` | Absolute directory (ADR 14) | One page of the commit log under an absolute directory: `{ ok: true, commits, hasMore }`. A commit is `{ oid, parents, subject, author, authoredAt, committer, committedAt, message? }`, where `parents` is empty for a root commit, `authoredAt` and `committedAt` are git's strict ISO-8601 times (the committer and its instant are their own fields, because a rebase or a cherry-pick rewrites one and not the other), and `message` (subject and body) is present only when the query asks for it with `withMessage`. The walk is `scope` (`"all"` for every local branch and tag, every worktree checkout's commit, and a detached tip; `"branch"` for HEAD's ancestry, the default) or a `ref` (a full ref name or a commit oid), which takes precedence; a ref that does not resolve to a commit is refused. `withMessage` with a one-commit query (`ref` = an oid, `max: 1`) is the pane's on-demand message read, so a list page never carries every body. Pages are `max` commits (wire cap `MAX_GIT_HISTORY_PAGE`, host default 150) starting after `skip`, in topological order so pages are stable for a fixed ref set (a ref that moves between pages can reorder the tail); `hasMore` is decided by reading one record past the page, never inferred from a short one. A truncated stream is refused rather than returned short. Remote-tracking namespaces, `refs/stash`, and `refs/notes` are not walked. No attachment, no Document push. |
| `gitRefs` | Absolute directory (ADR 14) | `{ ok: true, refs, worktrees, head }`: the repository's local branches and tags, every worktree checkout, and HEAD as the query saw it (null for an unborn HEAD). A ref is `{ kind: "branch" \| "tag", name, ref, oid, current }`; `name` is short, `ref` is the full ref a history query names, `oid` is the commit the ref names (an annotated tag's peeled commit, so rows join by oid), and `current` marks the branch this worktree has checked out. A worktree is `{ path, oid, branch, bare, current }`, where `branch` is null for a detached checkout and `oid` for an unborn one; `current` marks the checkout containing the queried directory. Annotated tags are peeled by `for-each-ref`, never parsed from decoration strings; a ref list too large for the host cap is refused rather than presented as partial. No attachment, no Document push. |
| `gitResetPreview` | Absolute directory (ADR 14) | What resetting one worktree to one commit would change: `{ ok: true, head, target, commits, files, uncommitted }`. The object is the *worktree*, not the queried directory: every read runs at `rev-parse --show-toplevel`, so a Project cwd inside a checkout still resets and counts the whole checkout. `head` is the checkout's HEAD at read time (null for an unborn HEAD) and the value `gitReset` is held to; `target` is `{ oid, subject }` of the resolved destination; `commits` is `{ leaving, unreachable, subjects }` — `leaving` counts `target..HEAD`, `unreachable` the subset no other ref or worktree checkout reaches (the two are separate losses, so the dialog never inflates one into the other), and `subjects` names the newest few; `files` is `{ paths, changing, updated, removed, restored }` for the tracked paths `git diff --name-status <target>` changes — a capped sample, the exact count, and the split by what happens to each path (updated: content replaced; removed: only the worktree has it, so the reset deletes it; restored: only the target has it, so the reset writes it back; a rename counts once). Every path here is recoverable, because the target holds the result and HEAD holds what is replaced; `uncommitted` is `{ staged, unstaged, untracked }`, each a `{ paths, count }` sample from `status --porcelain=v1 -z` where the count is exact and the paths are capped. A truncated list is refused, never sampled as if complete. No attachment, no Document push. |
| `gitReset` | Absolute directory (ADR 14) | The one mutating verb on this surface: `{ directory, target, clean, expectedHead }` → `{ ok: true, head, cleaned }`. Runs `git reset --hard <target>` at the worktree root (the index and the worktree are always dropped) and, when `clean` is true, `git clean -fd` — never `-x`, so ignored files stay. `cleaned` counts the paths the clean removed. `expectedHead` is the `head` a `gitResetPreview` reported and the write refuses with an `invalid` failure when the checkout has moved since ("The worktree moved since this preview"): there is no backup ref by decision, so that comparison is the only protection between a stale confirmation and discarded work. A target that is not a commit is refused. No Document push; a client that cached the checkout re-reads. |
| `console` | Daemon dev mode | `{ ok: true }`; forwards browser console data only when development mode is enabled. It does not change the Document. |

The attachment-bound verbs reject with `ok: false` when no Session is attached.
`readFile`, `listDirectory`, `gitBase`, `gitDiff`, `gitHistory`, `gitRefs`,
`gitResetPreview`, and `gitReset` are not among them: they carry absolute
paths (ADR 14), so they need no Session to resolve a base, and a Connection
that never opened one can still browse the filesystem and the repository. Project-addressed verbs validate their `projectId` and, where
applicable, normalize and resolve the `stem` within that Project's session
namespace. `getDaemonInfo`, `listQueue`, `listFiles`, `asrCredentials`,
`textPolish`, and `console` are not Session reads.

## Runtime schemas

The vocabulary in this document is declared in two places, split by what each
can state truthfully. The *envelopes* — each verb's payload and reply, the
refusal, the request union, and the reply map — are `Static` of the schemas in
`core/protocol/wire-verbs.ts`: the type a handler reads and the check that
admitted the frame are one declaration, so there is nothing to keep in step.
The *values* a frame carries — the Document, its entries and their two lifecycle
forms, patches, addresses, cursors, listings, repository snapshots, the daemon
aggregate — are the model's, because an in-process producer names them; their
schemas re-encode them for the socket, and `wire-conformance.ts` holds the two
spellings equal at compile time. The schemas are the only place a runtime check
is written; the check itself is compiled once per schema object by
`protocol/schema-check.ts`, and a decoder looks its verb's schema up instead of
re-stating the field list.

- `wire-values.ts` holds what crosses the socket: the Document, its entries and
  their two lifecycle forms, patches, addresses, cursors, listings, repository
  snapshots, the daemon aggregate, and credentials.
- `wire-verbs.ts` holds one payload schema and one reply schema per verb. The
  request table is keyed by the verb, so a frame selects its own payload shape,
  and the reply table has the same key set — a verb with a request and no reply
  does not compile. Payloads exclude the correlation `id`: a frame with no
  usable id is discarded rather than refused, so the socket owns it.
- `wire-pushes.ts` holds the frames with no request behind them. These stay
declared in `contract.ts` rather than derived: a push carries a Document, a
patch list, or a listing row — the model values above — and the host builds one
incrementally, so the declaration is the shape its producer writes.
- `wire-conformance.ts` is the proof for the values: type-level assertions that
each value schema accepts exactly the interface the contract publishes. It runs
nothing; it fails to compile when either side moves.

One restriction is deliberately narrower than the type it is checked with: a
`thinkingLevel` is drawn from the protocol's fixed set at run time, while the
declared field stays `string`, because the value arrives from pi's own
vocabulary and a wire type that re-spelled it would push a cast into every
caller that already holds a name. The schema states the set; the field states
what a caller may hold.

Three rules follow from the schemas being the runtime truth:

- An object is closed, and a closed object is enforced. A frame is admitted
  only if it is exactly the declared shape, so a handler cannot come to depend
  on a field the protocol does not name, and a client that sends one hears about
  it (`Unexpected `futureField``) instead of having it silently ignored. Objects
  are built through `closedObject` for that reason; TypeBox's `Type.Object` does
  not forbid extra properties unless asked.
- Refusing is still the boundary's job. The schemas say what is admissible; the
  socket decoder says what to *say* about a refused frame (`Missing `x``,
  `Invalid `x``), because those words are what clients match on. Which failure is
  reported is decided, not incidental: `firstFailure` names the earliest
  declared property that failed, an undeclared property last, so a client fixing
  one field hears about the first one it would read. A field whose absence and
  whose wrong type are both "missing" (`projectId`, `stem`, `path`, an
  `entryId`, prose) is stated by the decoder's `MISSING_FIELDS`, which is the
  whole of the difference between the two words. A reply's diagnostic names the
  path that failed (`listSessions reply carried a malformed
  sessions[0].messageCount`) instead of a per-field sentence.
- The Daemon↔Worker socket is a second wire with its own owner. Its frames are
  declared in `host/worker/worker-schema.ts`, because a Worker frame carries
  Project configuration and runtime envelopes that `core` may not name, and
  `core` may not import `host`. It reuses the value schemas here, so the
  Document, patches, and listings are declared once for both sockets.

Every frame is checked in the direction it crosses, and nothing below the seam
re-checks one: a payload that reaches a handler, the mirror, or a listener has
already been validated, and the layers under the boundary work with the declared
type.

Checking has a cost, and it is the frame's own size. A request is a small control
frame and a reply is at most one page of rows. A push is the expensive direction
because it carries bulk: the client checks one per publication on its own thread.
That check runs pi-schema's compiled closures over the same TypeBox declaration
(`schema-check.ts` compiles each schema object once and caches the validator by
schema identity). The engine matters because the outer push schema is a union
over every push kind, so a schema walk re-walks the arms: replaying a recorded
session, all 209,942 frames admit identically, 20,000 of them check in ~24 ms
where `typebox/value`'s `Check` needs ~26 s, and a `replace` of the largest
recorded document (4,398 entries) drops from 2.9 s to 3.4 ms. A patch, which is
most of the stream, goes from ~1.9 ms to ~3 µs. The guarantee is unchanged — a
frame is still admitted only by its declaration, in both directions. The
alternative — trusting a frame because the same build produced it — would leave
the mirror open to a frame no type describes.
`test/suite/wire-producer.test.ts` remains as drift detection in the other
direction: it runs the real Manager and daemon verbs through a Connection and
checks every frame they emit, so a producer that stops matching the declaration
fails in the suite instead of at a user's socket.

## Patch operations

`PatchOp` is JSON Patch's `add`, `remove`, `replace`, and `move`, plus the
bridge operation `append`:

```ts
{ op: "append", path: string, value: string }
```

`append` concatenates its string value to the string at `path`. It is used for
streamed text, thinking, and growing string leaves in partial tool arguments.
An append may carry `lazy: true`: it targets a lazy field (a streamed tool
body), and the host withholds it from an observation whose demand does not
cover the op's path or an ancestor — exactly like the full-field replace it
encodes. `move` relocates a value; sealing does not use it, because an entry's
id is stable from its first event. All operations in one `Patch` are applied
in order as one mirror transaction. JSON Pointer
paths use the standard `~1` and `~0` escaping.

The host filters lazy paths per observation before a live patch leaves the
Worker. It never changes the canonical document. An entry-root or content-block operation
is sanitized as well, so a parent value cannot smuggle an unsubscribed lazy
field to the client.

## Initial-sync addressing

The initial-sync contract is cursor-aware:

- A valid `PrefixCursor` produces one multi-operation `patch` with a `session`
  reference. It adds the missing persisted suffix, current live forms, and full
  `status`.
- An absent or invalid cursor produces one `replace` with a `session` reference
  and the complete initial-sync projection.

The cursor is checked against the session file's ordered ids and the referenced
`sessionId`; it does not authenticate arbitrary client cache contents. Both
forms are address-bearing, so they establish the client's active cache key.
An observation clears its demand when initial sync is sent. This prevents pull
state from crossing Session boundaries.

## Transport compaction

A streamed turn is a run of live patches that differ in exactly one thing:
the appended string. The first frame of a run travels in full form; every
following frame that differs from it in exactly the appended value travels
as that value alone — a bare JSON string (`core/protocol/compact-codec.ts`).

The compaction is envelope-preserving. The codec holds the last full-form
compactable frame as a template and compacts only against it, and the
template carries every field of the frame — the attachment generation
included — so a frame after an attachment change can never match the stale
template: compaction across an attachment change is structurally
unrepresentable, and the decoded frame is the identical object the full
encoder would have sent. Ownership on the wire (architecture.md §7) applies to the
decoded frame unchanged. Any other difference — a different path, a
different op, a multi-op patch, a replace, a broadcast, an RPC reply —
fails the match and travels in full form, and a non-compactable frame
never touches the template, so an interleave cannot desync the pair.
Compaction requires message-ordered delivery (WebSocket ordering); a
transport without it must not enable it.

A message the client cannot decode or does not recognize — malformed JSON,
a bare string with no established run, or a frame shape outside the
protocol (an unknown push kind) — is never silently tolerated: the client
surfaces it (`BridgeClientOptions.onProtocolError`), and the web client
toasts and closes the socket, so the reconnect path's initial sync
repairs the stream. While the build check is still running, an undecodable
frame is held back: it may be a symptom of a build this client cannot read, and
only the check can tell that from a genuine bug (see Build identity).

## Build identity

There is no separate version number to bump. The app, the Daemon, and a spawned
Worker are one build — the Daemon serves the app's assets out of its own install
— so a peer is compared by build rather than negotiated with
(`core/build-identity.ts`).

A build reports a stamp `{ version, commit, date }`. **The commit is the
identity**: a rebuild of one tree is the same program, so `version` and `date`
are display metadata and only `commit` is compared (a `-dirty` suffix marks a
build of uncommitted work, so two such builds still match each other).

The Daemon is the authority: it reports its stamp in `getDaemonInfo` (and in
every `daemon_info_changed`), in the daemon-socket probe, and in the Worker
handshake.

- A **Worker** that reports another build is *reported*, not refused: the
  registration proceeds and the Daemon warns with both builds
  ([host runtime](../host/runtime.md)). Refusing would trade a warning for a
  stopped Worker, and the frames after the handshake are the only stream there
  is. The same applies to a process that probes the socket and joins as a
  worker: it proceeds with a warning.
- A **browser** cannot be refused — it is already running — so it compares
  `getDaemonInfo.build` with the stamp its own bundle was compiled with. Frames
  are held until that answer arrives (`infra/net/pushGate.ts`), so a mismatched
  client never applies a frame first and asks afterwards. A mismatch is a
  connection state, not a protocol error: nothing retries, because no retry can
  change either build.
- **Development is derived from the Daemon.** A source checkout's `npm run
  build` writes no stamp, so its Daemon carries the marker and the comparison is
  off for every peer — the browser stays quiet and a Worker gets no warning. The
  peers' own stamps never switch it off: a dev app or a dev Worker talking to a
  stamped Daemon is a real disagreement, and it is reported. A packaged build is
  stamped by `bundle-single.mjs`, which refuses a development web bundle so the
  check cannot be switched off by accident.
- The **remedy is the reload**: the Daemon serves the app, so a reload takes the
  copy it serves. When the assets on disk are not the running process's build, a
  second reload cannot help, and that case is stated as a restart of pi-bridge.
  See [web architecture](../web/architecture.md) for the surfaces.
