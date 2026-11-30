// ============================================================================
// Queue publication — the Daemon's queue frame and the state behind it.
//
// `contract.ts` names the source, the change, and the owner's surface;
// `publication.ts` implements the merge, the diff, the revision, and the
// single publication timer (host/runtime.md §Queue publication). Callers enter
// here only.
// ============================================================================

export type {
	QueuePublication,
	QueuePublicationOptions,
	QueueSliceChange,
	QueueSliceSource,
} from "./contract.ts";
export { createQueuePublication } from "./publication.ts";
