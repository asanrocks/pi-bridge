# ADR 0025: The browser Session component

**Status:** Proposed. Phase 1 (contract, instance, and navigation ownership) is
implemented; the app wiring and the remaining responsibilities are not. This
record is the adoption checklist; while it is Proposed it does not define
current behavior — [web architecture](../web/architecture.md) does.

## Context

Browser Session selection had one owner in prose and none in the type system:
the navigation reactor, the connection pipeline, the pull loop, the cache
base, and the global client/store each held part of "which Session does this
frame belong to". The component contract makes the selection state an instance
with injected dependencies, but production still reaches it through a
module-level facade, and two responsibilities named in the contract — cache
coordination and lazy pulls — are still performed by callers.

A boundary that only tests exercise is not an ownership boundary. The adoption
therefore proceeds in phases, each with a criterion that can be checked by
reading the call sites.

## Decision

Phase 1 (done). `web/src/infra/session/` owns browser Session selection behind
`index.ts` and `contract.ts`: the committed view, the pending transition and
its candidate, creation intents, the committed attachment generation, and the
cache base. `navigation.ts` is a facade that builds the production
dependencies and owns one instance. Closing an instance stops publication
synchronously and drains admitted work; a closed instance starts no new work.

Phase 2 (next). The owner of the WebSocket lifecycle (`useConnection`) creates
the controller with its dependencies and closes it on unmount and on
replacement. Consumers receive the instance instead of module-level functions.

Phase 3. Cache write-through planning, the cache baseline, and lazy-pull
demand move behind the same boundary. Document publication stays with the
connection pipeline until it can move with its ordering and convergence
guarantees, and the contract says so.

Phase 4. The facade is deleted and the boundary check no longer needs it.

## Acceptance criteria

- Production consumers use an owned instance; `navigation.ts` is deleted, not
  merely unused.
- No caller outside the component reads or advances the cache base; the
  contract no longer exposes `cacheBaseFor`/`advanceCacheBase`.
- Cleanup awaits the drain (or proves termination), and a closed instance
  neither publishes nor admits new work.
- Lifecycle tests exercise the production wiring for reconnect, superseded
  navigation, a late pull, and close.

## Consequences

Phase 1 pays for itself only if phase 2 lands: until then the app has one
implicit owner, which is harder to exercise than the module globals it
replaced. Phases are rolled into
[web architecture](../web/architecture.md), this record is deleted, and git
history keeps the rationale.
