// ============================================================================
// Session component entry — the only import path for browser Session
// selection outside `session/`.
//
// It exposes the factory and the contract. Every other file in the directory
// is private: `scripts/check-bridge-boundaries.mjs` rejects any import of one
// from another file, so the contract is the component's whole supported
// surface. Inside, each file owns one mechanism: `state.ts` the carried state,
// `messages.ts` the reactor's alphabet, `step.ts` the dispatch,
// `selection.ts` and `observations.ts` the decisions a message may make,
// `effects.ts` the awaiting, and `publication.ts`, `pulls.ts`, and `cache.ts`
// the instance mechanisms beside the machine.
// ============================================================================

export { promoteCandidate, type SessionCandidate } from "./candidate.ts";
export type {
	CachedPrefix,
	CommittedAttachment,
	CreateOptions,
	FlushScheduler,
	LocalSeed,
	PendingSessionTransition,
	PublishedAddress,
	RestoredAttachment,
	SessionCommands,
	SessionController,
	SessionDeps,
	SessionObservation,
	SessionPublication,
	SessionReplica,
	SessionResult,
	SessionRoute,
	SessionSelection,
	SessionSnapshot,
	SessionTarget,
	SessionView,
	SessionViewPort,
	SessionWire,
} from "./contract.ts";
export { createSessionController } from "./controller.ts";
/** The address a view names: the component records it and the store adapter
 * writes it, so both use this one projection rather than one each. */
export { addressOf } from "./state.ts";
