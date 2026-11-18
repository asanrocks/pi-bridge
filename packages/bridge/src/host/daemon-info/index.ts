// ============================================================================
// Daemon info — the aggregate the daemon reports and re-states when it moves.
//
// `contract.ts` names the registration source and the owner's surface;
// `publication.ts` implements the merge, the revision, the serialized read, and
// the coalescing loop (host/runtime.md §Queue publication, core/protocol.md
// §pushes). Callers enter here only.
// ============================================================================

export type {
	DaemonInfoPublication,
	DaemonInfoPublicationOptions,
	RegistrationInfo,
	RegistrationSource,
} from "./contract.ts";
export { createDaemonInfoPublication } from "./publication.ts";
