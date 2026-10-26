# Host Runtime

The host is the Node-side owner of live Sessions and the WebSocket protocol. A
Daemon owns static Projects, live Activations, and Connections. An Activation
contains one Manager and serves exactly one Session for its entire lifetime.
Activations are daemon-internal; the wire carries Session addresses and
references, never an Activation.

The canonical Session content is a `Document` owned by its Manager. The
Document and its patch protocol are defined in [the core data model](../core/data-model.md).
The host's initial-sync and lazy-field behavior uses the wire contract in
[core protocol](../core/protocol.md); this document covers the host ownership
and routing around that contract.

## Ownership and lifetime contracts

Every host owner follows one rule: **reserve before acquire; drain before
release.** `src/host/lifecycle.ts` makes it executable: a *scope* admits work and
owns teardown, a *slot* is one reserved resource with its stop and its cleanup,
and a *claim* is an exclusion or identity resource released only after every
admitted effect drains.

A slot that settles successfully stops being tracked, so a long-lived owner does
not retain released resources; a poisoned slot stays tracked for diagnostics. A
failed acquisition still runs the slot's stop, because a request that failed may
have produced effects on the other side. A claim release already in flight is
joined by drain and reported with its outcome, and the claim set is drained to a
fixpoint: a report says released only when no claim is held and no release is in
flight. The scope obeys the same rule it enforces, so `drain` publishes its single
report before requesting any stop — a child that calls `drain` shares that
promise.

| Resource | Scope and owner | End of lifetime and outstanding work |
| --- | --- | --- |
| Registration | One accepted Project-name set; the Daemon owns its incarnation/generation binding, and the names are the routing authority | Withdrawal removes the set and releases its observations. Old delivery and commands cannot follow a replacement registration |
| Session record | `(projectId, stem)` in one Worker; the record's lifecycle slot is reserved before the Manager factory and owns creation, Activation, and disposal | Disposal keeps the address reserved until the slot settles. A successful disposal frees it; a poisoned slot keeps it reserved, retains the Session-id claim, and refuses later opens rather than creating a second Manager |
| Worker execution | One Worker scope; it owns pending Manager factories, command invocations, first-prompt admission, archive operations, Session runtimes, storage locks, and durable Session-id claims | Shutdown stops admission, requests every stop, waits for admitted work and cleanup, then releases claims. A cleanup failure poisons the scope and retains the claims until process exit |
| Command | One invocation against an addressed Session; the Worker scope admits it before acquisition and the Worker owns its access hold | The hold spans asynchronous preflight and execution and is released on completion or failure. Shutdown requests the runtime stop, waits for the invocation to unwind, and only then releases exclusion; a drained invocation reports cancellation. Lost replies are uncertain and are not replayed |
| Observation | One lease tied to a Manager and a Connection; the Worker owns its access and lazy demand, and each receiving layer owns a slot for its wrapper | Release or disconnect ends demand even during acquisition. A failed readiness releases its own wrapper and access. Runtime disposal emits a terminal frame and frees the access instead of rebinding |

The scopes compose along lifetime boundaries: a registration ends while a Worker
and its admitted turns remain alive, and an observation can end while both
survive. Those events do not substitute for one another.

**Poison** is the failure state: cleanup could not establish that dependent
effects stopped, or a claim release outcome is uncertain. A poisoned owner
retains the claims whose effects are unaccounted for and refuses new work.

## Offline Mode

The daemon always starts pi-core in offline mode. `Daemon.start` writes
`PI_OFFLINE=1` and `PI_SKIP_VERSION_CHECK=1` into `process.env` before it
creates the ModelRuntime or loads extensions, overwriting any inherited value.
pi reads those variables at call time — tool binary downloads, catalog and
package refreshes, and other automatic startup paths — so the embedded runtime
observes one mode and bridge needs no second switch. There is deliberately no
online flag: a caller that needs pi-core's automatic network work runs pi
itself.

Offline mode covers automatic network activity, not network access in general.
The bridge performs no network I/O of its own: it restores model catalog data
from pi's on-disk store and refreshes it only when a client or extension asks.
Model requests, MCP servers, and extension code that ignores `PI_OFFLINE` still
use the network. The environment write is process-wide, so every Manager in the
daemon process inherits the mode.

## Startup Roles

An invocation takes one of two roles. A **Daemon** serves the web app and
delivers operations to registered Workers. A **Worker** owns Project
configuration, Sessions, the model runtime, and files, and registers its Projects
with a Daemon. The default launch hosts both in one process.

Local discovery uses one UNIX socket, `$HOME/.pi/bridge.sock`, independent of pi's
agent directory; `--socket` overrides it. The socket carries Worker registration
only — never the browser surface — so a local Worker needs no port guess and the
web listener stays free to move. Its parent directory is created before binding:
the default path lives under `$HOME/.pi`, and a standalone daemon hosts no Worker,
so nothing else would create it — a missing parent otherwise fails with EACCES and
names no cause.

```text
pi-bridge                     join a live daemon as a Worker, else start both
pi-bridge --mode=daemon       serve the web app and registered Workers only
pi-bridge --mode=worker       register this invocation's Projects, fail if no daemon
pi-bridge --daemon <ws-url>   register with a remote daemon (worker role)
```

A socket file proves nothing by itself. The default launch probes it with a `ping`
handshake and takes its role from the answer: a compatible reply means join as a
Worker, a missing path means start a Daemon, a refused connection on a UNIX socket
means remove the stale file and start a Daemon, and a listener that fails the
handshake — wrong protocol version, or not a bridge at all — is reported instead
of silently bypassed. A path that is not a UNIX socket is reported, never removed:
a refused connect also happens for a regular file, so entry type is checked before
any cleanup. A launch that loses the bind race joins the winner, which is the only
case where arrival order decides the role. Disposal removes the socket file, so the
next launch sees a missing path rather than a stale one.

Startup output states the chosen role, the accepted Project names for a Worker, and
the web address for a Daemon. A combined invocation says that it hosts the shared
Daemon in the foreground: exiting disconnects other Workers' browsers while those
Worker processes keep running. A standalone `--mode=daemon` exists so shared access
is not tied to the first Project's terminal. The web listener takes the first free
port of its default range and falls back to an OS-assigned one, so a preferred port
taken by another process costs a different address, not a failed launch; an
explicit `--port` is bound once and its conflict is reported instead of being
served on a port nobody was told about.

A Worker keeps serving across a Daemon restart. Its first registration must
succeed — an explicit worker launch with no daemon is an error — but once
registered it retries the same endpoint with bounded backoff, re-registering under
the names it already published so bookmarks and drafts keep resolving.

A registration is a transport relationship, not execution lifetime. When the link
drops, the Worker releases the accesses and observations that registration owned
but keeps its runtimes: `Worker.reclaim` re-claims the same Project names on the
same instance, so an admitted turn keeps running while the Daemon is gone.
Reclaiming a name set that no longer includes a live Session's Project is refused
rather than re-addressing that Session. Clients rebuild their observations from a
fresh replace; a command whose reply was lost is reported as uncertain and never
replayed.

## Projects and Session Addresses

A Project is static daemon configuration: one canonical, allowlisted directory
and pi's cwd-derived Session storage namespace. The daemon materializes
Projects from `--allow` entries:

- `<path>` derives the id from the canonical real path's basename, in NFC form
  and otherwise verbatim — a Project id is the directory's own name, not a
  slug.
- `<id>=<path>` supplies the id explicitly; the first `=` separates the id
  from the path, so the path may contain `=`.
- The path must exist, resolve to a directory, and be canonicalized with the
  filesystem.
- An id must be non-empty, must not be `.` or `..` (the URL layer resolves
  those away), and must not begin with `@` (the alias namespace, ADR 13). It
  must also be unique, must not collide with a root web-asset path, and two
  Projects must not resolve to the same pi Session storage directory. The id
  is a URL path segment and an address key, never a filesystem path, so no
  further character restrictions apply.

Project configuration is not persisted or discovered from Session files. The
Project id selects the address space and the Project cwd supplies the runtime
working directory. Clients receive Project ids and display cwd values from
`getDaemonInfo`; they do not derive storage paths from ids. The daemon serves
only the configured Projects.

A Session is addressed by `(projectId, stem)`. A stem is the canonical,
forward-slash relative path under the Project's Session directory, without
`.jsonl`. Empty components, `.`, `..`, NULs, absolute paths, drive-letter and
UNC forms, and a terminal `.jsonl` are rejected. Resolution uses filesystem
containment checks, including symlinks, so an existing target or an
intermediate directory cannot escape the Project's Session namespace.

Pi allocates a Session filename before its first flush. Therefore a fresh
Session can have an address and a live Activation before its file exists. A
nested stem remains a relative address, for example `work/review` resolves to
`work/review.jsonl` inside that Project's Session directory.

The durable `sessionId` comes from the pi Session header. It is the cache key,
not the address and not a replacement for the stem. A `SessionRef` combines
`projectId`, `stem`, and `sessionId` for initial sync. The daemon rejects a
`sessionId` claimed by two different `(projectId, stem)` addresses both during
startup scanning and when opening a Session. The storage path and the header
id are intentionally separate: a file can be addressed by its stem while its
header supplies the durable cache identity.

### Registration publication

A Worker advertises its Projects; the Daemon claims their public names
atomically. A derived name takes the first free suffix, an explicit name fails
instead of being renamed, and a name reserved for the Daemon's own surface (a web
asset root, `assets` among them) is refused before any name of that set is
claimed. The reserved check lives in the registry, so it fails exactly where the
Worker's own startup check would; because claiming is all-or-nothing, one
reserved name takes the Worker's other Projects down with it and the error names
the offending Project.

Names are claimed before the Worker can answer anything, so claiming and being
addressable are separate steps. The accepted set reaches clients only once the
registration is ready — its Project operations answer — because the directory is
navigation authority: publishing earlier would send an open app to a Project that
refuses every request. Clients receive an authoritative `workers_changed`
snapshot when they connect, followed by one ordered change per registration or
withdrawal. A link that drops withdraws its set through the same path a
withdrawal uses: the directory stops naming those Projects, the observations that
registration authorized end, and late frames from the dead link cannot reach a
replacement. The served-state subscription is installed before the readiness
handshake and buffers until it completes, so an event that fires while a Worker is
re-registering — a settle, a rename — is delivered instead of dropped.

Each accepted registration carries a fresh **generation** and an
**authorization** — the Daemon's incarnation id plus that generation. Cached
history is bound to the authorization: `openSession` drops a prefix cursor whose
`authorization` does not name the registration that currently owns the Project,
so a replacement receives a full replace even when the Project name and
`sessionId` match. The incarnation is what makes this hold across a Daemon
restart, where generation numbers start over. Authorization is routing state: it
never appears in an address and is not durable across Daemon restarts.

Delivery aggregation is the Daemon's: each serving Worker reports its own
active-session snapshot, and the Daemon publishes the union, so an
`active_sessions_changed` from one Worker never erases another's rows. A
capability report is bounded and failure-tolerant, so one unhealthy execution
environment cannot take the directory down with it: a Project-scoped
`getDaemonInfo` queries only the Worker serving that Project, and a Worker that
misses the report deadline contributes the report it last answered instead of
delaying a healthy Project's reply. The Project list itself comes from the
directory, so a report only enriches its rows with cwd and defaults, and an
unqueried Worker still contributes its Projects.

A registration can also end while the Worker is healthy. A Worker whose teardown
failed has retained claims it can never release, so it cannot serve again; it
reports `unavailable` once, and the Daemon withdraws the registration. The names
leave the directory instead of answering every open with a refusal, and a
replacement process can claim them. Startup rollback is the same rule applied
earlier: a Worker that never became addressable releases what it acquired and
never registers.

### Storage ownership scope

Execution ownership follows the filesystem, not the wire. Before constructing any
Manager the Worker takes one exclusive lock per Session directory
(`src/host/storage-lock.ts`) and holds it as a claim of its lifecycle scope, so it
is released only after every admitted Manager factory, Session runtime,
first-prompt admission, and archive move has drained.

| Event | Storage ownership |
| --- | --- |
| Worker starts | Locks every configured Session directory in sorted order before Manager construction; a failure releases what it acquired |
| Second Worker, same directory | Refused at startup |
| Worker shuts down | Released after every admitted effect has drained; a poisoned teardown retains the lock until process exit |
| Worker process dies | The kernel releases the SQLite file lock; the next Worker reuses the database and acquires it |

The lock is an exclusive SQLite transaction on a small database under a fixed
`/tmp` runtime directory, named by a hash of the canonical Session directory
plus its filesystem identity (device and inode); `TMPDIR` has no role. SQLite
uses the operating system's file lock, so acquisition is atomic and the kernel
releases the lock when the process dies. There is no stale owner to probe or
reclaim.

The database file is coordination state, not ownership: a leftover file is
ordinary and is reused by the next owner. `release` ends the transaction and
closes the database; it never unlinks the file. A non-regular, unreadable, or
corrupt entry fails startup instead of being treated as a stale lock. The runtime
directory is created private to the user; an existing directory with another
owner is refused, and a permissive mode is tightened when possible and refused
otherwise.

The lock names the canonical Session directory and its filesystem identity, so
symlinked Project or agent spellings converge on one entry while equal path
strings on isolated filesystems normally do not. Limits are explicit: the lock is
host-local and scoped to one user, so storage shared across machines or through
network filesystems is not excluded; processes that do not share the same `/tmp`
mount namespace are outside the guarantee; bind-mount aliases and filesystems
that report the same device/inode for different directories can still be
confused; a temporary-directory cleaner that removes the lock database while the
owner executes breaks exclusion; and a pi TUI, editor, or other program that does
not take the lock can still write these files. A runtime that cannot open or lock
the database reports the failure instead of serving the directory
unsynchronized.

## Manager

`createManager` builds one pi runtime and one canonical Document. It accepts
injected runtime, settings, SessionManager, model, custom tools, and `cwd`
dependencies. The daemon passes `sessionPath` when resuming a durable Session;
without it, pi allocates a fresh, initially unflushed Session. The factory
boundary is also the test seam.

A Manager is never rebound to another Session. Its runtime, Document,
The durable session id, cwd, session file, and creation timestamp all remain those of
the Session selected when it was created. This one-to-one rule prevents an observation — or a
group of them — from changing the Session served by an existing Activation.

The Manager applies pi events to its Document and emits patches to registered
listeners. At `turn_end` or `agent_settled` it reconciles against the durable
pi entries, updates live model, thinking, and context data, and then notifies
settled listeners. Reconcile seals provisional entries and assigns durable
entry positions. Idle model, thinking-level, and rename operations reconcile
when necessary; navigation updates the Document leaf directly so it preserves
the selected branch.

For in-flight timing the Manager keeps one bridge-only, in-memory
`toolCallId → start` map. On `tool_execution_start` it stamps the start and
projects `status.inFlightTools[toolCallId]` as the elapsed at emission time;
on `tool_execution_end` it clears the entry. Nothing is persisted or written
back into pi's model — the map exists so a client attaching mid-run, or
reconnecting after the browser closed, recovers the running tool's elapsed
from the initial sync. The client rebases the value onto its own clock, so
host/client clock skew does not leak into the displayed elapsed.

An `entry_appended` whose parent chain does not resolve in the Document is
not applied live. Mid-turn, the streaming assistant is a `pending:message`
provisional while pi has already persisted it under its real id, so an
append at that boundary (the git-stamp `tool_end` anchor) parents on an id
the Document does not know; applying it would move the leaf onto an
unresolvable chain and collapse the leaf path. Such entries defer to the
seal, which discovers them from the durable entries like any other
silently-appended entry. Known-parent appends — prompt stamps, bash entries,
and their `user_bash_end` stamps — still apply live.

The Manager API has these Session operations:

- `prompt(text, images?)` awaits the completed pi prompt operation.
- `promptAdmitted(text, images?)` resolves at pi preflight admission and lets
the turn continue in the background. The daemon uses this for the first prompt
of `newSession`.
- `executeBash(command, options?)` runs a user `!`/`!!` command in the Session
  cwd and records a `bashExecution` message. The host uses the persisted entry
  as the `user_bash_end` git-stamp boundary.
- `abort` clears queued steering text before waiting for pi to stop.
- `discardSteer` clears queued steering text without aborting the run.
- `setModel`, `setThinkingLevel`, `renameSession`, and `navigate` update the
  Session and reconcile or patch the Document as needed. `navigate` is the
  server-side mutation lock enforcement point: it throws while the Document
  is streaming or compacting, because branching swaps the LLM context under
  the in-flight turn (`agent.state.messages` is rebuilt from the new branch).
- `dispose` aborts and flushes the current runtime, unsubscribes from pi, and
  disposes the runtime.

`addConnection(handle, session, cursor?)` registers one Connection handle and
synchronously emits exactly one initial-sync frame before later live patches.
The frame is a cursor-aware patch when the supplied prefix cursor validates
against the current Session; otherwise it is a full replace. Both initial-sync
forms carry the supplied `SessionRef`. `removeConnection` removes the handle.
The Manager sends unfiltered patches; each Connection applies its own lazy
subscription filtering.

Each Manager bundles the hidden `pi-bridge.git-stamp` extension once. The
bundle remains bound to that Manager's runtime and its host trigger never
switches to another Session. Git-stamp writing is enabled by default and can
be disabled with `gitStamps: false`, primarily for tests. The complete stamp
contract is in [git-stamps.md](git-stamps.md).

## Connection

A Connection owns exactly one WebSocket and zero or more **observations**. An
observation is one Document sync: the Worker-side lease that retains the
Activation, its initial sync, its live patches, and its lazy demand. The wire
names each observation, so one socket can carry several Documents and a frame
never reaches another observation's mirror. `release` ends one observation
without closing the Session or cancelling an admitted turn; a socket close
disposes the Connection and releases every observation it held. `detach` is not
a wire verb.

Opening an observation asks the Daemon for the addressed Session; the Daemon
asks the Worker for a lease and installs a record before the request leaves, so
a release during acquisition frees whatever the acquisition later produces.
Initial sync is delivered before the acquisition reply, which is what makes the
reply a readiness boundary. Initial-sync frames are sent unfiltered and clear
that observation's lazy subscriptions; live patches are filtered against them
before the Connection sends them. A `pull` request names its observation and
reads from the lease's canonical Document; pulling a provisional path also
registers that path for that observation's subsequent live patches.

Session commands carry an explicit `target`: the Session address plus the
registration the user action was composed against. A socket may hold several observations, so a command never
infers its Session from whichever one happens to be current, and a command
composed before a navigation cannot be retargeted by it. The host validates prompt image envelopes and enforces the shared
image-count and image-size limits.

Navigation verbs are `openSession`, `newSession`, `release`, `closeSession`, and
`archiveSession`; they change observation or Activation state and route to the
Daemon. Query verbs are `listSessions`, `listActiveSessions`, `getDaemonInfo`,
`listFiles`, `readFile`, `listDirectory`, `gitShow`, `gitBase`, and `gitDiff`.
`readFile`, `listDirectory`, `gitBase`, `gitDiff`, and `listFiles` name the
Project whose Worker interprets the path: an absolute path only means something
inside one execution environment, so the Project selects the Worker rather than
serving as an allowlist. `gitShow` carries the target's binding for the same
reason. `pull` is Connection-local. `console` is accepted only in dev mode
and is a no-op acknowledgement.

## Worker transport

A Daemon reaches every Worker through the same contract (`WorkerLink`): an
observation is one operation that resolves the Session, retains its Activation,
and returns a releasable lease; commands carry their target and run under a
Worker-owned hold. The in-process Worker is an adapter over the same interface a
remote Worker implements, so routing and Connection code never branch on
locality.

A remote Worker registers over the Daemon's Worker endpoint (`/__worker`, an
upgrade path on the serving port, outside the asset surface). `src/host/transport.ts`
is the channel itself: a WebSocket, or an in-memory pair that delivers on a later
microtask so neither end re-enters. Both adapters drop malformed input and leave
the link usable, because one bad frame must not kill a link that carries a live
Document.

The channel uses one framing rule, the same as the browser channel: a frame with
an `id` and a `verb` is a request, a frame with `id` and `ok` is its reply, and a
frame with no `id` is a push. Observation frames and served-state events are
pushes. `observeSession` carries the target, a link-local observation id, and the
cursor; the Worker returns its lease synchronously and emits initial sync before
that lease's `ready` resolves, so the reply is the readiness boundary. Both ends
reserve their wrapper slot before the request or the factory can produce an
effect, which is what makes `releaseObservation` meaningful in every state: it
names the same id, and a release during acquisition requests the stop instead of
becoming a no-op. A failed readiness releases the link-local slot rather than
leaving it for a later release or a link close.

The observation id is the link's, not the browser's. Every browser socket names
its own observations from `obs-1`, so forwarding that id unchanged would make two
tabs share one Worker observation: the link allocates `wo-N`, keys its sinks by
it, and translates back to the Connection's id. A Connection id is client-named
(`obs-N`) or server-assigned (`srv-N`), and the two namespaces never overlap, so
a raw client that omits an id cannot release or hijack a browser's observation.

A link request has a bounded deadline except for the commands whose duration is
the turn itself: `prompt` and `recoverTurn` wait for the reply that means the
turn ended, and only a closed link rejects them, because a fixed deadline would
report a healthy multi-minute turn as failed while it kept running. A deadline
alone is not enough for an operation that creates Worker-side state: an
`observeSession` that times out can still finish on the Worker, so the abandoned
request releases its id and the Worker ends whatever the completion produced.

Silence is a failure, not an idleness signal: an open Session with no turn
running sends nothing for hours. Each end therefore sends a link-local heartbeat
frame, which carries no `id` and is consumed above push delivery, so it is
neither a request, a reply, nor a verb. A peer that sends nothing for the
deadline loses its link on the same close path as a socket drop — which is what
releases the registration, its observation wrappers, and its names — instead of
holding them until TCP notices, which can take hours. The timer is unref'd, so
liveness cannot keep a process alive on its own.

A link whose peer stops reading is closed at the delivery budget instead of
buffered, and that closure releases the observations and pending requests only
that registration owned. A link that closes drains its own scope of observation
wrappers on the close itself, so a caller that never returns to `dispose()` it
cannot leave a wrapper or an abandoned acquisition behind.

## Activation Registry

The Daemon starts with Projects but no Activations. It maintains:

- an Activation registry keyed by daemon-local activation id;
- an address index keyed by `(projectId, stem)`;
- pending activation promises keyed by the same address;
- the `sessionId` ownership index; and
- the Connection-to-Activation attachment index.

These registries are implementation state and never cross the wire.

Opening an address is resolve-or-create. An existing non-collecting Activation
is reused and its idle timer is cancelled. An in-flight creation is shared by
other opens for the same address. A collecting Activation is awaited and the
address is retried after disposal, which prevents a GC race from creating a
second Manager. Otherwise the daemon resolves the contained stem, creates a
Manager through the injected factory, checks the header `sessionId` owner, and
registers a new Activation. The Connection is then attached to that Manager
with its optional cursor.

An Activation never serves another Session. Several Connections may share one
Activation, while each Connection has at most one attachment. Attaching a
Connection releases its former daemon attachment first, so a Connection move
cannot leave two registry references behind. If a socket closes while an open
or new-session operation is still in flight, the daemon does not attach the
disposed Connection and arms normal idle collection for the Activation.

## Activation Collection

An idle Activation is collected only when it has no attached Connections. The
collection check also defers while the Manager is streaming or compacting. A
durable Session, or an empty unflushed Session, uses `idleGcMs`, whose default
is five minutes. An unflushed Session that already has entries uses
`unflushedIdleGcMs`, whose default is thirty minutes because disposing it can
drop entries that have not reached disk. These delays are daemon policy and
are injectable for tests, not client configuration.

The timer callback rechecks attachment and streaming state under the same
`collecting` reservation used by `openSession`. Collection calls the shared
Manager disposal path, keeps the address reserved through async disposal,
removes the Activation and Session ownership indexes, clears Connection
bookkeeping, and broadcasts the resulting active-session snapshot. Collection
never deletes a Session file.

`closeSession(projectId, stem)` is an explicit kill, not idle collection. It
normalizes and resolves the Project address, requires an active non-collecting
Activation, and immediately uses the same collect/dispose path regardless of
attached Connections, streaming state, or idle policy. It then refreshes the
Project's first session page. The current host protocol does not emit a
`session_closed` push: attached sockets are not actively notified or detached
by this operation, and a client must reconnect or navigate to obtain a fresh
attachment. No `session_closed` frame is part of the implemented
`ServerPushMessage` set.

`archiveSession(projectId, stem)` closes a Session, then moves its file under
the reserved `.archive` prefix of the Project's session directory. The close
is unconditional and uses the same collect/dispose path as `closeSession`
when an Activation exists; a dormant Session has none, so only the move
happens. The move follows disposal because disposal finalizes an in-flight
turn, which can create or advance the file. An archived Session is neither
discovered nor addressable: the scanner and the startup `sessionId` conflict
scan skip the prefix, and `normalizeStem` rejects it. The verb refreshes the
Project's first page; when it had an Activation, the active-session snapshot
broadcast from collection covers that side. A missing durable file (a fresh
Session whose first turn never flushed) is an error reply — the close still
happened, but nothing was archived.

The timer model and its reservation invariant govern this runtime.

## Session Operations

### `newSession`

`newSession` requires a non-empty text prompt and a Project id. The Daemon
creates a fresh Manager, derives its allocated stem from the Manager's session
file, and registers the Activation. Before attaching the Connection it applies
an optional `model` and `thinkingLevel`, then calls `promptAdmitted` with the
text and optional images. A `model` pick without a `thinkingLevel` gets one
explicitly — the chain a fresh session on that model would resolve (per-model
override, else the settings default, else pi's `DEFAULT_THINKING_LEVEL`),
clamped to the model — so a pick never inherits the placeholder default
model's clamped level from `setModel`'s re-derivation. Events that arrive
before attachment remain in the canonical Document and are covered by the
synchronous initial sync.

If model selection is unknown or prompt admission fails, the fresh Activation
is disposed and the RPC returns an error; no empty Session is left behind. On
success the Connection attaches with no cursor and receives its initial sync,
then the RPC returns the `SessionRef`. The Project home can hold a client-side draft, but daemon Session creation
always has a first message.

### `openSession`

`openSession` takes a Project id, normalized stem, and optional prefix cursor.
It resolves or creates the address, waits through any collecting Activation,
and attaches the Connection to the resulting Manager. It is not a
transactional switch: the Connection releases its existing attachment before
the new attach is completed. A failed open returns an error from the Daemon.

### `archiveSession`

`archiveSession` takes a Project id and a normalized stem. It looks up the
address's Activation and collects it when one exists — a close, not a GC, so
streaming state and attached Connections do not defer it. It then moves
`<sessionDir>/<stem>.jsonl` to `<sessionDir>/.archive/<stem>.jsonl`, creating
the archive directory tree. Both the source and the destination directory are
containment-checked, so a symlinked `.archive` cannot redirect the move
outside the Project namespace. The move refuses to overwrite an existing
archived file. The Session file survives; it merely leaves discovery, and
moving it back is a manual filesystem operation.

### `recoverTurn`

`recoverTurn` derives a broken tail from the Document and repairs it; it refuses
when the tail is not recoverable (a normal stop, a bare user tail, or work
appended after the dead message) and while a turn is in flight. The derivation
reads the leaf path's tail run — the entries after the last run-starting entry
(user message, context custom message, branch summary, compaction) — and picks
one of two actions:

- **Retry**, silently, from a clean boundary: no interrupted work is re-run or
  re-sent and nothing is added to the transcript. `failedTurn` (the run's last
  assistant ended in `error` or `aborted` with every tool result answered)
  branches past it; `unfinishedTurn` (all tool calls answered, no final
  assistant) is a bare continue, because the tail already is a valid boundary.
- **`Continue.`**, a visible user turn: tool calls were left without results or
  the run ended at a terminated tool, so side effects are uncertain. Recovery
  branches past the dead turn and re-prompts with a terse instruction, letting
  the agent work out the impact itself.

The kind is stamped into `status.recoverableTurn` (wire-eager) and the client
renders the corresponding affordance; the verb re-derives the boundary and
refuses on mismatch with that status field. The silent continuation runs outside
pi's prompt wrapper, so the Manager tracks it: `abort` and `dispose` await it,
and its exit path re-derives the boundary and clears `isStreaming` because no
agent-settle event follows. It therefore gets no automatic retry or overflow
handling, which is an accepted limitation. Recovery never re-runs interrupted
work or manufactures missing tool results.

### `release`

`release` ends the named observation's lease, subscription, and access hold. It
acknowledges that release without closing the Session or cancelling an admitted
turn; other observations and command holds remain independent. Connection
teardown releases every observation. `detach()` is an internal Connection
method, not a wire verb.

### Session listing

`listSessions(projectId, max?, cursor?)` recursively scans the Project's
contained `.jsonl` files and overlays live Activations, so an unflushed live
Session is included. A live entry wins over a disk row for the same stem. Rows
are ordered by descending file mtime, with the in-memory Session-header
creation time used before first flush; equal times are ordered by descending
canonical stem. The cursor is exclusive and compound: `{ sortTimeMs, stem }`.
The reply reports `sessions`, `hasMore`, and the last row as `nextCursor`.

`SessionInfo` carries `projectId`, durable `sessionId` when known, stem,
`active`, `isStreaming`, timestamp, and available name, first-message text,
latest-message preview, message count, and last-activity time. A durable file
supplies metadata; an unflushed active Session supplies the live Document. For
an active row the live latest-message preview and last-activity time win over
the file scan; `timestamp` remains the durable sort key (mtime / header
creation). `listActiveSessions` uses the Activation
registry instead of a disk scan, is global across Projects, is not paginated,
and returns the same row shape ordered by timestamp.

`getDaemonInfo` returns the static Project list, per-Project fresh-session
model and thinking defaults, available model metadata, the daemon-global
`pinnedModels` list resolved from pi's global `enabledModels`, the
normal-tier `visibleModels` keys resolved from the bridge settings file,
supported thinking levels, and dev-mode state. Model defaults are resolved
from each Project's settings and the shared model runtime; they are display
data and do not pin a future `newSession` request when the client omits an
override. The thinking level is the pre-clamp resolution (per-model override
for the default model, else the settings default, else pi's
`DEFAULT_THINKING_LEVEL`); the client clamps it to the displayed model's
supported levels, which is the level the session runs at. One known gap: a
per-model thinking-level override (`modelThinkingLevels` in pi settings) for
a model the Project home *picked* — rather than the default — is host-side
state the reply does not carry, so the display ignores it while the session
runs at the override. Pinned models is one daemon-global concept (ADR 15): a project-level
`.pi/settings.json` `enabledModels` override is not reflected, and the
`setModelPinned` verb writes the same global list (broadcasting
`pinned_models_changed`).

### Files and repository detail

`listFiles(prefix, projectId)` is attachment-free. It resolves completion
against the named Project's cwd, returns at most forty matching entries, marks
directories, sorts directories first, and omits hidden entries unless the
prefix begins with `.`. This Project-addressed form is what the Project-home
composer uses before a Session exists.

`readFile` and `listDirectory` are the browser's content and structure
queries (ADR 14). Both are attachment-free and absolutely addressed: the
request carries the path, so no Session is needed to resolve a base, and a
Connection that never opened one can still browse. `~`-rooted paths are the
one non-absolute form accepted, expanded host-side because the client has no
HOME; everything else must be absolute. For a snapshot state the host finds
the repository containing the path (from the nearest existing directory
ancestor, so a deleted path still resolves) and translates the path to a
repository-relative one — `<rev>:<rel>` or `:<rel>` for the index — running
git from the repository root. A path outside a repository has no snapshot
view and is `absent`.

`readFile` returns one path's content at one state. `"worktree"` reads the
filesystem fresh; a pinned oid or `"head"` reads the commit's tree, and
`"index"` reads the staged blob. All states cap content at 256 KiB and report
the path, original byte count, and truncation flag. A missing path is a value,
not an error: the reply is `absent` for a deleted file, a path not in a
commit's tree, a directory (`cat-file blob` rejects a tree), or an unmerged
index entry. Binary content (a NUL byte in the first 8 KB) is reported as
`binary` rather than decoded. A state that does not resolve is an error, not
an absent path: a failed blob read is only called `absent` after the state
itself is verified (`rev-parse <rev>^{tree}` for a commit, `ls-files` for the
index), so an unreachable recorded commit or an unreadable index stays a
failure.

`listDirectory` returns one directory's immediate children. Live listings read
the filesystem; `"head"`/commit listings use non-recursive `git ls-tree`, and
`"index"` listings derive immediate children from the flat staged path list
(the index holds no tree objects). `.git` is never listed — machine state, not
project content — and entries are capped at `MAX_DIRECTORY_ENTRIES` with the
remainder reported as `omitted`. A missing directory, or a snapshot state for
a path outside a repository, is `absent`. A listing that cannot be read at all
— an unreadable state, a spawn failure, an index listing over its byte cap —
is an RPC error, never an empty directory, so the client can say the directory
is unreadable and retry it on the next expansion. Listing is lazy: one
directory per expansion, never a recursive scan.

`gitShow` is attachment-bound and runs `git show --stat --no-color` in the
attached Manager's cwd. The commit must be a 40- or 64-character lowercase
hex object id. The command has a five-second timeout and a 128 KiB output cap;
invalid, unreachable, failed, or timed-out requests return an RPC error. This
is an explicit viewer query, not part of automatic Document synchronization.

`gitBase` resolves the comparison base for reviewing one commit: the first
parent's oid, or the repository's empty-tree oid when the commit is a root
commit, so a commit card can open the browser on `commit` vs `base` without
the client knowing git's parent syntax or a hash-algorithm constant. It is
attachment-free and scoped by an absolute directory, like `gitDiff`. An
unreachable commit is an RPC error; the empty-tree oid is an internal diff
base, never offered as a picker value.

`gitDiff` is the browser's *directive* query: it returns the file list,
statuses, and line counts between two states — a pinned object id, `"head"`
(the repository's current HEAD, resolved at query time), `"index"`, or
`"worktree"` (valid only as the new state) — and never patch text. It is
attachment-free and scoped by an absolute directory. Two directives are run
per query: `git diff --numstat -z` is the authority for which files are
listed, and `git diff --raw -z` supplies the status letters (added, modified,
deleted, renamed, copied, typechange, unmerged). Both use fixed flags
(`--no-color --no-ext-diff --no-textconv -M --relative --literal-pathspecs`)
so repo config cannot alter the output. `--relative` (explicit, so it
overrides `diff.relative` config) makes every path relative to the requested
directory and scopes the directive to that subtree. The three trees make the
state pair a matrix rather than a symmetric pair: `--cached` compares against
the index, and an index-valued base is the reverse (`-R`) of the canonical
commit → index diff. A worktree-side diff also lists untracked, non-ignored
files, which git's own diff never reports: they are enumerated with
`ls-files --others --exclude-standard` (directory-relative, so the same base),
capped at `MAX_UNTRACKED_FILES` with the remainder reported as
`untrackedOmitted`, and carry no line counts. The changed-file list itself is
capped at `MAX_DIFF_FILES` with the remainder reported as `filesOmitted`.
Each directive stream is byte-capped as a memory guard (16 MiB — hundreds of
thousands of `numstat` records, far above a realistic diff). A byte-truncated
`numstat` cannot supply an exact `filesOmitted`, so it is refused as an RPC
error rather than presented as a partial list; a truncated `raw` stream is not
fatal, and the status letters past the cut fall back to `unknown`. State values
are validated before any spawn: only the exact sentinels and lowercase hex
oids are accepted, and `"worktree"` is invalid as the old state.

The content half of the browser is `readFile` (above): each file section
fetches both ends of the pair and diffs them in the client. There is no patch
parser and no patch byte cap; a truncated snapshot is refused for diffing
rather than rendered as a phantom tail. Like `gitShow`, failures and timeouts
are RPC errors; the browser is read-only — no verb here mutates the repository
or the index.

### Bridge settings and model visibility

The daemon reads `<agentDir>/bridge/settings.json` on each `getDaemonInfo`
(ADR 15). It is a bridge-owned preferences file, separate from pi's
`settings.json`, so bridge needs no pi setter. Its `visibleModels` field is an
array of canonical `provider/modelId` minimatch patterns, matched
case-insensitively against the full `provider/modelId` reference. `/` is a path
separator, so `*` stays within a segment and `**` crosses them: `deepseek/*`
selects the models DeepSeek serves and never an OpenRouter-routed model, while
`**/claude-*-5*` reaches a routed `openrouter/anthropic/claude-…`. A pattern
without `/` matches nothing. An optional `:thinkingLevel` suffix is stripped.
The daemon resolves the patterns against the catalogue it already reports and
returns the matched `provider/modelId` keys as `visibleModels` on the reply.

A missing, unreadable, or malformed file, an absent key, or an empty array
means no filter: every non-pinned model is normal. There is no watcher, so an
edit is picked up at the next `getDaemonInfo`. The daemon never writes the
file; the preference is hand-edited until an editing verb exists.

## Pushes and HTTP Serving

A `sessions_changed` push is Project-scoped. It contains the Project id and a
fresh first page of up to ten `SessionInfo` rows, with its pagination flags
and cursor. The Daemon publishes it after a Session settles, after a rename,
and after explicit close disposal; a settle also refreshes metadata when a
fresh Session first reaches disk.

An `active_sessions_changed` push is global. It contains the complete current
`listActiveSessions` snapshot. The Daemon sends it when an Activation is
registered or collected and when a Manager's streaming state changes; settled
listeners also refresh it. Connections receive these pushes regardless of
which Project they currently have attached.

The Daemon serves the built web assets and the SPA shell from one
`AssetSource` — the disk web root in development, the base64 map inlined at
bundle time in the single-file binary. The HTTP routing is identical for both;
only the I/O differs. A request whose first path segment is a top-level entry
of the asset surface (a build output name, plus vite's `assets/`) is a
resource: a miss is a 404, and a traversal under the root is rejected by the
source's containment check before any read. Every other path is a client
address: the Daemon returns the shell and the web client resolves it, so an
unknown Project or alias lands on the launcher rather than a 404. Project ids
colliding with root asset names are rejected at startup so an asset cannot hide
a Project route. The shell is served `Cache-Control: no-cache`; content-hashed
`assets/` entries are immutable. The same process owns the WebSocket server
used by Connections.

The web client turns these frames into URL-driven navigation and a Document
mirror; the overall layer relationship is described in
[architecture](../architecture.md).
