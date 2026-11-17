// ============================================================================
// Session component entry — the only import path for browser Session
// selection outside `session/`.
//
// It exposes the factory and the contract. `controller.ts` (the reactor and
// its steps) is private: `scripts/check-bridge-boundaries.mjs` rejects any
// import of it from another file, so the contract is the component's whole
// supported surface.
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
	SessionResult,
	SessionRoute,
	SessionSnapshot,
	SessionTarget,
	SessionView,
	SessionViewPort,
} from "./contract.ts";
export { createSessionController } from "./controller.ts";
