// ============================================================================
// Entry projection component: the only entry lifecycle.
//
// Persisted conversion, live-event reconciliation, sealing, settle, and the
// bootstrap Document all live here. Callers observe transitions; they cannot
// assign a lifecycle form.
// ============================================================================

export type {
	EntryProjection,
	EntrySnapshot,
	ProjectionTransition,
	ProjectionView,
	SessionLifecycleEvent,
} from "./contract.ts";
export { projectEntry, toEntry } from "./convert.ts";
export { createEntryProjection, createProjectionView, initFromEntries } from "./projection.ts";
