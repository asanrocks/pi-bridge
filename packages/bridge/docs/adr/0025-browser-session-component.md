# ADR 0025: The browser Session component

**Status:** Proposed. Phases 1-3 (contract, instance, navigation ownership,
replica/publication/cache, and lazy pulls) are implemented; the production
wiring and the facade removal are not. This record
is the adoption checklist; while it is Proposed it does not define current
behavior — [web architecture](../web/architecture.md) does.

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

Phase 2 (done). Replica ingestion and document publication moved behind the
boundary: the component buffers live patches, applies an initial-sync barrier,
publishes the replica's document and revision on an injected schedule, and
plans cache write-through and repair from the document it published. The
connection pipeline is now a router that decides nothing about Session
content.

Phase 3 (done). Lazy-pull demand, in-flight bookkeeping, and retries moved
behind the same boundary; `pullQueue.ts` is a forwarder to the component, and
the store holds no loading set.

Phase 4. The owner of the WebSocket lifecycle (`useConnection`) creates the
controller with its dependencies and closes it on unmount and on replacement;
consumers receive the instance instead of module-level functions, and the
navigation facade is deleted.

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
