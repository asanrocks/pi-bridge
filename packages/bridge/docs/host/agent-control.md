# Agent control

Codex MultiAgentV2 multi-agent tools over bridge Sessions. One Agent is one
**Session**: its JSONL file, address, Document, and user-visible row are
unchanged. The tools are one presentation of that Session to another agent; they
add no second kind of runtime.

Source: `src/host/agent-control/` (`control.ts` the live tree, capacity, waits,
and residency; `tools.ts` the pi tool surface and its Codex parameter rules;
`mail.ts` the inter-agent envelope and settlement payloads; `addressing.ts` the
canonical task-path grammar; `policy.ts` the role briefs), the
`spawnControlledAgent` path in `src/host/worker/agent-coordinator.ts` (Session
creation, context fragments, the path/stem mapping), and
`src/core/agent-contract.ts` (the tool names and the mail payload the host
writes and the browser reads). Tool behaviour is specified against Codex's v2
surface, because the model's policy — when to delegate, when to wait, how to
read a status — is part of that contract, not an implementation detail.

The component is the whole of what a Session runtime knows about the
collaboration surface: `createSessionRuntime` takes an `AgentToolProvider` —
the tools bound to the calling Session — and the Worker wires the concrete
control plane in when it builds each runtime. The tree, delivery, probing, and
the storage layout enter the component as `AgentControlDeps`; nothing above the
runtime reaches a record operation. Outside code imports the entry or the
type-only contract; the boundary check declares which modules the entry wraps
(the control plane, path grammar, mail envelope, and role briefs), so the pi
tool surface in `tools.ts` is not a second public module.

## Shape

The first Session to spawn is the **root** of a tree. Its canonical path is
`/root`; a child's path is the slash-joined task names below it, so a child of
`/root/task1` spawned as `task_3` is `/root/task1/task_3`. Every record carries
`rootId`, `parentId`, `depth`, and its canonical path.

A target resolves by thread id, then by path: an absolute path stands as
written, anything else is relative to the caller. There is no bare-name search —
`task_3` from `/root/task1` means `/root/task1/task_3` and nothing else — so an
ambiguous reference fails with ``live agent path `/root/task1/task_3` not found``
instead of reaching a different agent. Task names and references are validated
with Codex's messages (`agent_name must use only lowercase letters, digits, and
underscores`, ``agent_name `root` is reserved``, and so on), so a spawn can never
build a path outside the tree. Targets resolve inside the caller's tree only;
cross-Project agents are not supported.

Creation reuses the `createSession` choreography: a claimed address, fresh
Manager (or a `SessionManager.forkFrom` branch for `fork_turns=all`),
registration, the model choice and optional reasoning effort, then one admitted
first task delivery.
Every child's SessionManager is rooted at the child's own directory, which is
what makes the spawn's storage layout the tree (below).
The Worker then mints an actor capability for the child and holds it: a
controlled agent is a live capability, so idle collection cannot reap it. The
file stays and the Session remains openable like any other. `fork_turns=all` on
a Session whose file does not exist yet inherits nothing — `SessionManager` only
creates the file with a conversation — so it behaves as `none` instead of
failing.

A spawned Session's address is its file name: `<sessionDir>/<spawner stem>/
<task name>.jsonl`. The path a parent addresses (`/root/a/b`) and the file the
daemon scans (`a/b`) are one string, so the tree is read from addresses and
nothing records the relation — no sidecar, no metadata field, and no second
source for the sidebar, which projects the hierarchy from the rows it already
has (`sidebarTree`). The claim is made before anything is created and before the
spawn can await: `reserveSessionFile` creates the file exclusively, so two
concurrent spawns cannot both take one task name, and a name already on disk — a
closed child's file, or a spawn that crashed — is refused with ``agent path
`/root/a/b` is already in use`` instead of being overwritten. A name is freed by
trashing the file, never by closing the agent. A failed creation removes its
claim, so a retry can use the name.

A claim that was never filled is not a Session. `SessionManager` writes the
session header as soon as it takes the file over, so an empty file is a name a
spawn reserved and died before using: the daemon reclaims it and claims the name
again, because keeping it would make that task unspawnable for the life of the
Project. Nothing in the file distinguishes such a claim from a write that has not
landed yet, so the reclaim is limited to claims this process does not hold in
flight — one daemon owns a Project's session directory, so a still-empty claim it
did not make belongs to a process that is gone. A filled name is still refused,
and a dormant address whose file is only a claim is reported missing rather than
bound as an empty agent.

A spawn writes no place: Inbox and Later are the user's attention list, and
only the user's own prompt may put a Session there, so the child stays Archive,
the absence of a record. The queue slice still carries a live spawned Session —
derived from its runtime and the place of the queued Session above it — so the
sidebar can draw it under that tree without making it a member: Inbox counts,
the keyboard ring, and the launcher's queue ignore an Archive row. The browser
then draws such a row only while it is running or while the Session on screen is
it or its spawner, so the slice is reachability rather than a permanent row. A
user's prompt to the child promotes it like any other message. Dormant
descendants are not derived, because finding them would mean walking the history
the queue is not allowed to walk (host/runtime.md §Queue publication). A spawned
Session is not part of a history page either — its file is a directory down — so
the browser asks for a spawner's directory when it draws that spawner
(`parentStem` in host/runtime.md §Session listing) and receives its children
whole, which is what puts an unloaded child under the Session being read.

The child is also given `session_info` set to its task name. The file name
carries it already; the row's title is the place a reader sees it, and without
it a row is titled by its first message, which is the protocol envelope.

A child's own children nest the same way, so depth is directory depth: a child
of `/root/a/b` spawned as `c` is stored at `a/b/c.jsonl` and addressed as
`/root/a/b/c`. Because the hierarchy is structural, trashing a spawner trashes
its subtree (see `trashSession` in `runtime.md`), and the sidebar draws the tree
rather than the location groups: a live descendant follows its spawner into the
root's group, except one whose place is more attentive than its spawner's (an
Inbox child of a parked or archived parent), which stays a root of its own group
with a `↳` mark naming the spawner. A child whose spawner is not rendered at all
— an archived parent whose page is not loaded — sits at depth 0 with the jump.

The mapping between a canonical path and a file belongs to the Worker alone
(`stemForAgentPath`), because it is storage layout: a spawn composes a child's
stem from its own, and every other address — a settlement's parent, a reply to
the root — is asked for through `AgentControlDeps.addressOf`. The control plane
holds paths and never derives a stem, so a layout change cannot leave a second
copy of the arithmetic behind.

## State ownership

The control plane holds topology and policy; it does not hold a second copy of
runtime state. Four invariants keep that true:

- **Capacity is claimed, not counted.** A spawn or an idle follow-up reserves its
  turn synchronously, before the first `await`, and hands the reservation to the
  record as soon as the record holds the turn — a claim and the pending turn it
  created must never both count, or one turn costs two slots for the whole run.
  Counting live records alone lets concurrent callers each pass a check that
  predates every child. The tree root's own running turn is counted beside its
  children's, because the bound is "including you"; its liveness is the root
  runtime's phase read synchronously at claim time.
- **Liveness is the runtime's.** `ControlledAgent.isBusy()` answers `running`;
  an admitted-but-not-yet-started turn counts as running too, so pi's phase cannot
  lag an admission. A tool handler never writes a terminal state: admitting a new
  turn only clears the one it replaces, and it clears it before the admission
  awaits. `Manager.startWithContextMessage` is admission-style like
  `promptAdmitted` — its promise resolves as started when pi reports the
  triggered run's start, or steered when the running turn takes it, not when
  the triggered run settles — so a delivery never holds a lock for a turn. A
  call during the agent-settled emission waits for that boundary first, and the
  admission carries the runtime's settlement sequence so an old settlement
  cannot clear the state of the turn it admitted. A task steered into a running
  turn keeps any debt that turn already owed.
- **A terminal state is the settlement event's, applied on the record's chain.**
  State changes for one record run through its serialized chain; delivery
  admissions serialize on a sibling chain and release the state chain while
  `startTask` awaits, so a settlement can still land during an admission. The
  admission carries the runtime's settlement sequence at its admission point:
  a settling event before that point belongs to the turn it replaced, while one
  after it belongs to the new turn, so an old settlement cannot clear a new
  turn's pending state or owed answer. The handler records the outcome before
  reading the result text, so status never lags the settlement, and a later read
  only fills in the payload while that settlement still owns the record; the
  owed answer is still delivered if a newer turn has since taken the record. A
  failed admission rolls back only when no settlement landed while it awaited.
  A turn that settles while an interrupt is in flight keeps its result; the
  interrupt reports the status observed before dispatch, as Codex does.
- **A record is a cache of durable facts.** Everything a record reports is either
  the address's or the Session file's, so any process may lose the record without
  changing what it would have said. A reloaded agent's status is seeded from the
  branch's last assistant message, a tail that needs repair reads `interrupted`
  rather than `pending_init`, and a re-attached record clears the admission the
  dead runtime held instead of reporting a turn that will never settle. Reload,
  attach, settlement, and eviction run on the record's state chain; eviction
  holds that chain until its runtime has finished collecting, so a concurrent
  address waits and loads the replacement instead of binding a second handle to
  the dying runtime. When the registry collects an Activation, the Worker tells
  the control plane which binding was collected, so a late notice cannot clear a
  newer runtime that shares the durable session id; the record's identity and
  settlement stay so the next address loads the file instead of using a closed
  handle. Accepted mail is written to the journal (`worker/mail-journal.ts`)
  before it is steered, because a steer is the one delivery pi keeps in the
  process; entries for one recipient are serialized on that recipient's chain,
  never on a Project-wide lock, and the journal file's read/rewrite pairs are
  synchronous.

## Tools

| Tool | Semantics |
| --- | --- |
| `spawn_agent(task_name, message, model, fork_turns?, reasoning_effort?)` | Create a Session and admit `message`. Returns **only** `{task_name}`, the canonical path — Codex hides spawn metadata by default. The result details also carry the child's Session id and stem (hidden from the model, like every `details` field), which is what lets the transcript open the row the path names. `model` is required, so every spawn states the model it runs on instead of inheriting one silently; `reasoning_effort` stays optional. `fork_turns` defaults to `all` and accepts `all`, `none`, or a legacy positive turn count (read as `all`). `fork_context` is rejected by name; the model and effort choices are accepted under either fork mode. No `agent_type`: see the divergences below. |
| `send_message(target, message)` | Hand the target a `MESSAGE` fragment as work: `pi`'s trigger-turn delivery starts the recipient's turn when it is idle and steers the running one, so a message can never land as an inert row in a history nobody is working. The tree root is the exception — it is the Session doing the calling, and a child's message there only wakes a wait and waits for the next prompt. A message owes no answer (see the delivery section), and its envelope is the same `MESSAGE` Codex sends. The model-facing body is empty, as Codex's is; the result's details carry the `submission_id` matching the recipient's agent-message entry. |
| `followup_task(target, message)` | Deliver a `NEW_TASK` fragment to a turn that starts if the target is idle and steers it otherwise, so the input lands as an agent message rather than as a user turn the human never wrote. Rejects the root; an idle target must find a free turn slot. Empty body plus the same `submission_id` in details. |
| `wait_agent(timeout_ms?)` | Wait for mailbox activity — a fragment landing, a delivery accepted, steered input, a child's execution settling, or the turn's own stop. Returns `{message, timed_out}` — never content. Complete at 30 s, floor 10 s, ceiling 1 h; a below-floor request is clamped and the message says so, and a request above the ceiling is rejected (`timeout_ms must be at most 3600000`) rather than clamped. Mail and input are monotonic counters snapshotted before their listeners are installed, so either landing in that window still wakes the wait instead of blocking it to the deadline. A child's execution settling wakes it too, without content of its own: a turn that ended interrupted owes no answer, and a turn the human started owes the parent nothing either, but both change what the tree says, and a wait that only woke for an owed answer would keep its caller blind until the deadline. The wake says that something happened; `list_agents` and the transcript say what. The stop is the turn's abort signal: pi's loop awaits this call, so a wait that ignored it would keep `abort` — and the runtime's disposal, which waits on the same turn — behind the deadline. |
| `interrupt_agent(target)` | Abort the current turn; the Session stays addressable. Returns `{previous_status}`. Rejects the root and the caller itself, as Codex does; an idle agent keeps its settled status. |
| `list_agents(path_prefix?)` | Live agents in the caller's root tree as `{agents: [{agent_name, agent_status}]}`. The tree root is listed first and the rest sort by path. The prefix is resolved against the caller, then matched on a segment boundary (`/root` matches everything). |

Tool names are flat: Codex renders its `collaboration` namespace as a
Responses-API namespace, which pi's tool registry cannot carry, and flat names
are the form Codex itself emits for providers without namespace support.

`agent_status` is Codex's tagged union, not a flat enum: one of `pending_init`,
`running`, `interrupted`, `shutdown`, `not_found`, or an object —
`{completed: string | null}` / `{errored: string}`. The completion payload is the
same text the spawner receives as its `FINAL_ANSWER` fragment, read from the
branch past the entry a `fork_turns=all` fork copied last: inherited parent text
is the parent's answer, never the child's. `list_agents`
reports the root through a runtime probe: a root that has not run a turn yet
reads `pending_init`, and after a settlement the probe reports the last execution
outcome, so an interrupted or errored root reads as such instead of a
synthesized completion. An unloaded agent has no status to report and is
omitted, as Codex omits agents it cannot load.

## The child learns who it is

The child's first input is the same envelope Codex sends, not the bare message:

```
Message Type: NEW_TASK
Task name: <the child's canonical path>
Sender: <the spawner's canonical path>
Payload:
<message>
```

That `Task name` is the only place a subagent learns its own path, which is what
makes its own relative references (a bare `task_3` means its own child) and the
paths it builds when it spawns meaningful, and it is what the `spawn_agent`
description promises.

## Every agent is briefed on the contract

The envelope names a path; it does not say what to do with it. Codex injects a
developer-role fragment per Session for that, and the bridge sends Codex's role
text as a `multi_agent.role_instructions` context fragment. The text is adapted,
not copied: Codex's `functions.exec` note and its `to=/root` addressing describe
tools the bridge does not have, so both are dropped, and its model-override
guidance is replaced: Codex offers `model` as an optional override, while the
bridge requires it, and the Worker applies it under a full-history fork.

- a child is briefed before its envelope — that its turn's text leaves to its
  parent without a tool call, how inter-agent messages are shaped, and that all
  agents share one working directory and filesystem;
- a full-history fork additionally carries Codex's inherited-history boundary:
  the copied branch is ancestor context, earlier identities, tasks, and
  approvals belong to the ancestors, and inherited tool calls are historical;
- a Session is briefed as root the first time it spawns, carrying Codex's
  default explicit-request-only delegation policy, the concurrency bound and the
  "prefer longer waits (minutes)" guidance that keeps a coordinator from polling;
- both carry the model guidance: `model` is required on a spawn, and a spawn that
  runs on a different model or effort than its parent belongs with
  `fork_turns="none"`, because a full-history fork copies the parent branch.

A Session receives its first brief once: a spawned Session is marked at
registration, so it never later receives the root brief when it spawns its own
children. The text is re-sent when a compaction ends, because the summary
replaces the history the fragment lived in; the Worker subscribes to the
runtime's compaction event for that. It is still not re-derived every turn as
Codex does, so the text is only as fresh as the last injection.

## Completion is pushed, not polled

A settlement pushes Codex's fragment into the **spawner's** context:

```
Message Type: FINAL_ANSWER
Task name: <spawner path>
Sender: <child path>
Payload:
<child's last assistant text>
```

Delivery is `Manager.sendContextMessage`: while the spawner's turn is running
the fragment is steered, so it lands before that turn's next model request — the
point Codex drains queue-only mail at, and the reason a coordinator that spawns,
does other work and does not poll still receives every result inside the turn it
spawned from. When the spawner is idle the fragment is appended and waits for
the next prompt, because a result is not a request for work: a settlement never
starts a turn, and neither does the collaboration brief. The two *tools* that
hand an agent work go through the sibling entry point
`Manager.startWithContextMessage`, which starts an idle recipient's turn and
steers a running one, so a `MESSAGE` or a `NEW_TASK` is one agent message in the
transcript either way and neither can leave its input in a history nobody is
working. That call is admission-style: it resolves once the triggered run starts
(or a running recipient takes the steer), never when the run settles, so a
coordinator's own delivery never holds the mail path its child's turn will need.

An errored payload is truncated first — Codex's middle cut and marker, at 3,600
characters rather than its 900-token budget — so a failing child cannot flood its
parent's context.

Agent mail is transcript content: each fragment carries
`details = {bridge: "agent_message", kind, sender, recipient, submissionId}` and
`display: true`. The details' canonical paths decide the browser surface: mail
from an ancestor (`sender` is a segment-boundary prefix of `recipient`) renders
as its own user-like turn in the collaboration hue at the entry's path
position, while mail from a sub-agent (or a sibling, or a legacy entry with no
recipient) renders as a folded tool-like row in the receiving turn's action
list at its arrival position. The row joins the receiving turn's action list —
it is accumulated like a block — so the calls before and after it stay one turn
and one group; it is a turn of its own only when the Session has produced no
assistant turn since the human's last prompt. Sub-agent mail never nests into
the spawn card that created its sender: every envelope stays chronological at
the position it arrived, and the card's collapsed row counts the replies in its
group. A `FINAL_ANSWER` also carries the settlement it reports as
`outcome: "completed" | "errored"` (absent for an interrupted turn, which sends
no payload); the envelope text is unchanged and the field only labels the row,
so a failed child reads as a failure rather than as an ordinary answer. The
first task of a spawned child takes the same agent-message path: its `NEW_TASK`
envelope carries the same details, so the child's transcript shows a parent
message rather than a user turn the human never wrote. The collaboration brief
stays `display: false`: it is policy, not mail. The same `submissionId` rides in the sending tool's result details, which
the model never sees — the model-facing body stays empty as Codex's is — so a
reader of the two Session files can pair acceptance with arrival: a `Stop` can
clear the steer queue, and the sender's call would otherwise claim a delivery the
recipient never received. Nothing renders that id: the browser carries no tool
details, so the pairing is file-level.

pi has no assistant-authored context item, so a fragment enters the model's
context as user content; the `Sender:` line carries the attribution Codex gets
from an `agent_message` item. Codex sends the same body with the assistant role,
in its analysis channel — the one difference the bridge cannot remove.

A settlement for a spawner whose runtime is gone is delivered by loading the
Session its address names, so a collected coordinator still receives the result
on its next prompt. Delivery stays best effort, as Codex's terminal-result
delivery is: a failed load or send is dropped, because a result is not a message
the model sent and its absence must not surface as a tool failure.

A delivery into a *running* recipient is a steer, which pi keeps in the process
until the turn's next request; a crash in that window, or a Stop that clears the
steer queue, would drop a fragment whose sender already holds a
`submission_id`. Accepted mail is therefore journaled first, in one file per
Project (`<sessionDir>/.pi-bridge/mail`, keyed by stem), and drained against the
recipient's own transcript: an id already carried by an entry is never sent
twice, and one that is not is sent again. Which of the two pi does is not
decided here — the published activity phase is patched by the event that starts
a run, so a delivery that guessed from it would be one event behind the run it
means to join — the fragment is journaled either way, and only the drain that
finds it already present pays for the check. Each line records how the recipient
takes it (`trigger`): a task replays as a task, so a reloaded child starts
working instead of reading the task as context in an idle history.

The drain runs when a Session registers — a human opening it is enough — when
its own execution settles (the point where the steer queue is empty), and after
a resume, so a crash costs a reload instead of the message. A standalone
replayed task enters the control plane's admission path, so the replayed turn
claims a slot, reports running, and owes the spawner the same answer a fresh
task would. What was just sent stays journaled until one of those checkpoints
reads the transcript again: whether a steer landed is only knowable once the
turn it joined has ended. Until then the runtime's in-process record of steered
submission ids keeps a later drain from reading the still-queued fragment as
missing and sending it twice; a replaced runtime has no such record, so the
journal replays to it. Drain work is serialized per recipient stem, so fragments
for one Session stay in acceptance order while another Session's mail and
drains proceed independently.

An answer is owed only for a task the collaboration plane handed over. A child is
a normal Session, so the human can open it and prompt it directly; that turn's
text stays where it belongs, because the debt is set by a spawn or a follow-up
and cleared by the settlement it ends. A `MESSAGE` starts a turn without setting
the debt: a message is input to work the recipient owns, and answering it would
report a result nobody delegated — the caller reads progress from the tree. Capacity still counts such a turn
(`isBusy` is the runtime's, and the work is real) and the child's status still
reports it — the child's last turn is the child's status, whoever started it —
but it is not the parent's `FINAL_ANSWER`. A delegated turn that ends interrupted is the other side of the
same rule: the answer is owed, so its settlement wakes the wait, but there is
nothing to deliver and the wake says only that something happened.

`wait_agent` exists only to yield the coordinator's turn early. It wakes when
mail lands in the caller's own mailbox — a `MESSAGE` or `FINAL_ANSWER` fragment,
or a `followup_task` through the sibling entry point, which Codex also counts as
mailbox activity — when text is admitted into the caller's own turn
(`Manager.onInput`, notified from pi's admission preflight), or when the turn is
stopped. It reports which happened without content. The stop case is what keeps
Stop immediate: the tool's abort signal is the only wake that can arrive without
the caller's own context changing, and pi's idle-wait (with the runtime's
disposal behind it) waits for this call to return.

## A dormant child is loaded, not lost

The records are runtime state, so a Worker restart, idle collection, or
residency eviction leaves an address with no runtime behind it. A target that
resolves to such an address is loaded before the tool uses it: the Worker maps
the canonical path back to the file the tree was built from (`<spawner stem>/
<task name>`) and opens that Session through the registry the browser uses,
reusing an already-live registration when one exists. The loaded Session keeps
its transcript, title, and place; only the control record and its capability are
new. A record rebuilt from storage starts from what the file records — the last
assistant message's stop reason and text, or `interrupted` when the tail needs
repair (ADR 16) — so a reload never turns a Session that ran into
`pending_init`; an evicted record keeps the status it had and only regains a
runtime. Repairing that tail stays the explicit `recoverTurn` verb: re-running
tools is the human's decision, not a side effect of an address being loaded.

Loading is per address, not a scan: `list_agents` still reports live agents and
the root, and a dormant child that is never addressed stays invisible even
though any tool can reach it by path. Reuse of a *task name* is a separate rule —
`spawn_agent` still refuses an address whose file exists, because that file is an
existing Session's transcript, so a caller that wants a new child picks a new
task name.

## Limits

- Concurrency: 4 **running turns** per tree, checked before a spawn and before a
  follow-up that starts an idle agent. Codex counts admitted turns the same way,
  so a settled agent frees its slot and no close tool is needed — which is why v2
  has none.
- Depth: none. Codex documents its depth limit as v1-only.
- Residency: 32 live runtimes per tree. Past that, settled runtimes are unloaded
  (capability released, record and status kept). A follow-up, message, or
  interrupt addressed to an unloaded child loads it back from its address, so
  eviction costs a reload rather than reachability.

These are process-local policy, not persisted state. A Worker restart ends the
records: children remain as ordinary Sessions at the addresses their parents
recorded, and one is loaded again when a tool addresses it. `list_agents` cannot
enumerate a tree whose records are gone. Control is runtime; the Session and its
address are durable.

## Known divergences from Codex

- **Fragment role.** Codex delivers inter-agent messages as assistant content and
  the role brief as developer content; pi has no assistant-authored or
  developer-authored context item, so both arrive as user content.
- **`send_message` continues an idle recipient.** Codex's `send_message` is
  queue-only: into an idle thread it lands as context and nothing runs. The
  bridge hands it over through the trigger-turn entry point, because a delivered
  message that nobody acts on reads as a delegation that went quiet, and the
  transcript cannot show the difference between "queued for later" and "stalled".
  A message still owes no answer (it is not a task), and the root is still
  queue-only: a child cannot start the coordinator's turn.
- **Reload path.** Codex reloads an evicted child through its parent and holds
  its mail in the controller mailbox until then. The bridge loads the Session its
  address names when a tool addresses it — the parent's involvement stops at the
  path — so mail is queued after the load, and a child nothing addresses stays
  unloaded and unlisted.
- **Role text is re-injected per compaction, not per turn.** Codex re-inserts
  the policy every turn; the bridge injects it at spawn and again when a
  compaction ends, so a summary cannot erase it but a long turn runs on the text
  it started with.
- **A Stop defers a steered fragment.** Steering is what lands a completion
  inside the running turn, and pi's abort clears the steer queue; Codex's mailbox
  survives an interrupt. The journal is what keeps the message: it is delivered at
  the recipient's next request instead of inside the interrupted turn.
- **`model` is required.** Codex's `model` is an optional override under either
  fork mode; the bridge makes it a required parameter, so a spawn always states
  the model it runs on, and the role brief asks for the caller's own model
  rather than Codex's "do not accept overrides" clause.
- **No role registry.** Codex omits `agent_type` unless roles are configured and
  loads each role's config layer from TOML. The bridge has no role registry, so
  the parameter is not offered and naming one fails with Codex's
  `agent type is currently not available` rather than being silently ignored.

## Non-goals

`wait_agent` does not return a transcript, and `list_agents` does not return
message history. `agent_type` is not accepted: see the divergences above.
