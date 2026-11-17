// ============================================================================
// transport — the browser-facing wire layer of the daemon.
//
// A Connection owns one WebSocket, one attachment, and the RPC demux: it
// serializes the three attachment-changing transitions, stamps observation
// frames with the attachment generation, and dispatches every other verb to a
// handler table. `contract.ts` is the surface the daemon implements
// (`DaemonVerbs`) and what a handler may touch (`VerbContext`), so neither side
// reaches the other's implementation.
//
// Private here: the handler tables and the Connection's transition machinery —
// a caller imports this door, never `connection.ts`.
// ============================================================================

export type { AttachedSession, SessionOpener } from "./connection.ts";
export { Connection } from "./connection.ts";
export { connectionVerbHandler } from "./connection-verbs.ts";
export type { DaemonVerbs, VerbContext, VerbHandler } from "./contract.ts";
