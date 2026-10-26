# ADR 18: Worker Composition and Ownership

**This record states why; the permanent docs state what.** Behavior lives in
[the architecture](../architecture.md), [host runtime](../host/runtime.md),
[core protocol](../core/protocol.md), and [web architecture](../web/architecture.md).
Nothing here is a specification.

## Context

The bridge began as one process that was both routing authority and execution
owner. That conflates three lifetimes: a transport relationship (a Daemon link),
an execution lifetime (a Session's runtime), and an observation (one view of one
Document). A registration can end while execution continues, a runtime can end
while the registration is healthy, and an observation can end while both survive.
Representing those as one owner produces leaks at every seam: a resource created
after its owner enumerated its children, a lock released while a Manager was
still being constructed, an observation kept for the life of the process because
it was installed one continuation too late.

The first design considered an object kernel: client peers, independently
addressed meta objects, journal or facet migration, and one generic
synchronization primitive. It was rejected because the domain already provides
the boundaries — a Project is a directory, a Session is a file, an entry is a
message — and a generic peer/object registry would become a second, unvalidated
model of them. Explicit addressing plus a small set of typed operations is
cheaper to reason about and cheaper to secure.

That review also produced two statements the rest of this record depends on:

> **Ownership identity.** Every resource has exactly one owner at every instant.

> **Ownership closure.** Its record is installed before it can produce an effect
> or be transferred. Teardown stops admission, drains every effect the owner
> admitted, and only then releases exclusion and identity claims. A failed drain
> poisons the owner and retains the claims protecting effects whose cleanup is
> uncertain.

The short form is: **reserve before acquire; drain before release.**

## Decision

### Roles and routing

A **Worker** owns Project configuration, Session storage, Activations, the model
runtime and extensions, repository reads, and Git. A **Daemon** owns the web asset
surface, browser Connections, the Worker registry, and delivery. The Daemon never
constructs a Manager, scans Session storage, or reads Project files; the Worker
never serves assets and knows nothing about Connections.

Separating them is only useful if a Worker can be reached from elsewhere, so
routing is a wire concept from the start: a Worker registers its Projects, the
Daemon claims their public names atomically, and one `WorkerLink` interface covers
the in-process adapter and a Worker over a socket. Routing code therefore never
branches on locality, and the in-process case cannot drift into a second state
machine.

Registration is the routing authority, and it is a transport relationship rather
than an execution lifetime. Every accepted registration carries a **generation**
and an **authorization** (the Daemon's incarnation plus that generation). Commands
name the registration they were composed against, cached history is bound to it,
and delivery is bound to it, so a replacement registration cannot receive the
previous owner's commands, replies, observations, or cached prefix — including
across a Daemon restart, where generation numbers start over but the incarnation
does not.

### Execution exclusion

Registration cannot keep two processes out of one Session directory, because it
ends with its link while execution continues. Exclusion therefore lives next to
the filesystem: one exclusive lock per Session directory, taken before any Manager
is constructed and held as a claim of the Worker's lifecycle scope. The lock is an
exclusive SQLite transaction, so the kernel releases it when the process dies;
there is no stale owner to probe or reclaim, and a timeout or PID file is not
evidence that an owner stopped. A Worker that cannot establish exclusion refuses to
serve rather than writing unsynchronized.

The earlier registration-scoped storage identity was removed: it refused unrelated
equal paths on different hosts and could not outlive link loss.

### Observation termination

An observation is one Document sync: a Worker-owned lease retaining the Activation
and lazy demand, addressed by an id the receiving link allocates. It has one
terminal transition and never rebinds to a replacement Manager. Initial sync,
acquisition settlement, and termination are separate facts: a caller release
during acquisition wins even over an earlier runtime terminal; a terminal that
arrives before the reply still releases the lease; a terminal after the reply keeps
the acquisition successful and ends the observation. Marking termination precedes
external callbacks, so a throwing sink cannot skip its own cleanup, its siblings,
or the runtime's address and Session-id release.

Every receiving layer releases what it owns on every terminal path: the Worker its
subscription, demand, and access; the protocol server its link-local record; the
remote link its sink and remote lease; the Connection its delivery record; the
client its observation record and ingest eligibility; the browser its candidate and
coalesced writes.

### Ownership closure

`src/host/lifecycle.ts` is the rule made executable: a **scope** admits work and
owns teardown, a **slot** is one reserved resource with its stop and cleanup, and a
**claim** is a resource whose release has safety meaning (storage lock, durable
Session-id reservation, address reservation).

Reservation is synchronous, so it exists before the factory can produce an effect.
A slot starts at most once; a reserved slot never runs its factory; a late
completion can only fill an existing reservation; a failed acquisition still runs
the slot's stop, because a request that failed may have produced effects on the
other side. Teardown stops admission, requests every stop, waits for admitted
acquisition, operation, and cleanup work, then releases claims to a fixpoint — a
report says released only when no claim is held and none is in flight.

The library obeys its own rule: `drain` publishes its report before requesting any
stop, and a claim release records itself before invoking its callback, so a
synchronous throw or a re-entrant drain cannot report closure beside a pending
release. A primitive that enforces a rule without obeying it is only a convention.

**Poison** is the failure state: cleanup could not establish that dependent effects
stopped, or a claim release outcome is uncertain. A poisoned Worker retains its
claims, refuses execution, drains its other children, and announces `unavailable`
once — the Daemon withdraws the registration instead of answering every operation
with a refusal, and a worker-role process exits rather than reconnecting to a
Worker that refuses reclaim. A missing Session, a rejected prompt, or a cancelled
acquisition cleans up completely and poisons nothing.

Ownership composes along lifetime boundaries, not transport topology: a Worker
owns construction, commands, admission, moves, and exclusion; a Session record owns
one runtime and its address and id claims; a registration owns the leases and
delivery of its link; a browser observation owns its Mirror and publication
authority.

### Link liveness

An idle Session produces no traffic, so silence cannot be inferred from the absence
of work. Each end of a Daemon↔Worker link sends a link-local heartbeat — no `id`,
consumed above push delivery — and a peer silent for the deadline loses its link
through the same close path as a socket drop. Without it a half-open socket would
pin a registration, its names, its observation accesses, and its own reclaim path
until TCP noticed, which can take hours.

### Browser boundary

The shell routes one endpoint at a time, but the client keeps one socket,
`BridgeClient`, and Mirror set per endpoint; switching releases the routed
observation on the endpoint it leaves. One navigation controller owns selection and
publication: every transition captures its endpoint, client, target, and
registration when it starts, only a transition that still owns navigation may
commit, and the previous observation keeps its lease until the successor's initial
sync arrives. Commands read the selection at the start of the user action and then
carry it, so a later navigation cannot retarget them.

The client keeps its own observation record because it holds no host claim.
Importing the host scope would add a second, claim-free state machine for the same
guarantee.

## Rejected alternatives

- **Object kernel / generic peer registry.** Independently addressed meta objects,
  client peers, and journal migration add a second model of the domain that no
  invariant validates.
- **Registration-scoped execution exclusion.** A registration ends with its link;
  storage ownership must not.
- **Timeout, PID file, or stale-owner probe** for reclamation. None proves that the
  previous owner stopped.
- **Linear types, move semantics, or `using`.** TypeScript cannot prove that a
  promise did not capture a handle past drain, and `using` is lexical-only and
  needs emit, which the erasable-syntax rule excludes. Types stay guardrails; every
  use still needs a runtime check.
- **`AbortController` as the primitive.** Cancellation is not drain: it does not
  wait for cleanup, and nothing accounts for a claim that failed to release.
- **Automatic retry of a failed claim release.** A retry can expose storage or an
  identity to a successor while the old effect may still run.
- **Per-layer `finally` blocks.** Correct in isolation and wrong at the seams;
  that is what this record replaces.
- **Daemon-side cache validation by generation alone.** A restarted daemon starts
  numbering over, so the incarnation is part of the identity.
- **A second web listener per Worker.** One serving surface plus registration
  keeps the browser protocol single, and the asset surface unshared.

## Consequences

Positive: lifetimes compose through one rule instead of duplicated admission and
cleanup bookkeeping; a late completion can only fill an existing reservation;
failed teardown becomes an explicit, inspectable poison state instead of ambiguous
retained locks and freed identities; and the same contract is exercised over an
in-process and a remote adapter, which is what keeps the two from drifting.

Negative: poisoning reduces availability — a Worker whose teardown failed must be
replaced by a process instead of retrying release in place, and an address or
Session id associated with a failed teardown is never reused; tests need
controlled barriers and must run the same contract over both adapters; and
poisoning is not recoverable in place, by design.

Two costs are accepted rather than hidden. The storage lock's runtime directory is
a fixed per-user `/tmp` path with no override, so a runtime where `/tmp` is not
writable refuses to serve — fail-closed rather than unsynchronized, with no escape
hatch. Transport compaction is removed, because a bare append value cannot name the
observation it belongs to; envelope bytes are spent on the remote-daemon path in
exchange for routable frames.

No wire verb was added for ownership or liveness; the heartbeat is a link-local
frame. The intentional user-visible changes are failure handling (a poisoned or
dead Worker's Projects leave the directory instead of accepting operations that
cannot succeed) and role selection (a second invocation adds its Projects to a
running Daemon rather than serving its own copy of the app).

## Non-goals

Persistent global Project ids; multi-Worker execution of one Project; cross-Daemon
registry federation; automatic host discovery beyond one local socket; process
supervision; sandbox orchestration; authentication; a generic object or peer
system; redesigning conversation data, local persistence, idle-collection policy,
or Document projection; making failed teardown recoverable in place; and proving
ownership for non-cooperating editors, TUIs, or network filesystems outside the
storage contract.
