// ============================================================================
// transport — the browser-facing wire layer of the daemon.
//
// A Connection owns one WebSocket, one attachment, and the RPC demux: it
// serializes the three attachment-changing transitions, stamps observation
// frames with the attachment generation, and dispatches every other verb to a
// handler table. `contract.ts` is the surface the daemon implements
// (`DaemonVerbs`, composed of the six capabilities a verb can address) and what
// a handler may touch (`VerbContext`, which names them separately), so neither
// side reaches the other's implementation.
//
// Private here: the handler tables, the socket decoder, and the Connection's
// transition machinery — a caller imports this door, never `connection.ts`.
// The entry carries `Connection` and the type-only seams; the attachment shape
// a transition produces is part of `attach`'s signature, not a name a caller
// needs. The boundary gate declares `connection` and `contract` as this
// entry's only modules.
// ============================================================================

export { Connection } from "./connection.ts";
export type {
	DaemonAttachmentVerbs,
	DaemonQueryVerbs,
	DaemonRepositoryVerbs,
	DaemonServiceVerbs,
	DaemonSessionVerbs,
	DaemonSettingsVerbs,
	DaemonVerbs,
	VerbContext,
} from "./contract.ts";
