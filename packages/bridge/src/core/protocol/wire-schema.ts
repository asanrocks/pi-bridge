// ============================================================================
// Wire schema — the shapes the protocol's runtime checks are compiled from.
//
// `wire-values.ts` declares what crosses the socket (the Document, its entries,
// the listings, the credentials), `wire-verbs.ts` declares the request and reply
// of each RPC verb, and `wire-pushes.ts` declares the frames with no request
// behind them. `wire-conformance.ts` proves at compile time that each schema
// still describes the interface `contract.ts` publishes, so the two cannot drift
// silently.
//
// The module is browser-safe (no Node, no DOM) and free of policy. Refusing a
// frame and phrasing the refusal stay with the boundary that admits it — the
// transport's socket decoder for a browser frame, the worker link for a worker
// frame — because that is where the error vocabulary lives.
//
// The Daemon↔Worker socket is a second, host-owned wire: its frames are declared
// in `host/worker/worker-schema.ts`, because a Worker frame carries Project
// configuration and runtime envelopes that `core` may not name. Both wires reuse
// the value schemas here, so one declaration still governs the Document,
// patches, and listings on either side.
// ============================================================================

export { Check as checkSchema } from "typebox/value";
export * from "./wire-pushes.ts";
export * from "./wire-values.ts";
export type { WireReply, WireRequest } from "./wire-verbs.ts";
export * from "./wire-verbs.ts";
