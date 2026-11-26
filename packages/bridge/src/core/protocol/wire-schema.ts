// ============================================================================
// Wire schema — the shapes the protocol's runtime checks are compiled from.
//
// `wire-values.ts` declares what crosses the socket (the Document, its entries,
// the listings, the credentials), `wire-verbs.ts` declares the request and reply
// of each RPC verb, and `wire-pushes.ts` declares the frames with no request
// behind them. Verb payload and reply types are `Static` of those schemas; the
// value and push schemas are held to the interfaces `contract.ts` publishes by
// `wire-conformance.ts`, so the two cannot drift silently.
//
// The module is browser-safe (no Node, no DOM) and free of policy. Refusing a
// frame and phrasing the refusal stay with the boundary that admits it — the
// transport's socket decoder for a browser frame, the worker link for a worker
// frame — while the vocabulary that refusal states (`failure.ts`) is declared
// once and carried by both, so a kind is never re-encoded per socket.
//
// The Daemon↔Worker socket is a second, host-owned wire: its frames are declared
// in `host/worker/worker-schema.ts`, because a Worker frame carries Project
// configuration and runtime envelopes that `core` may not name. Both wires reuse
// the value schemas here, so one declaration still governs the Document,
// patches, and listings on either side.
// ============================================================================

import { firstFailure, type SchemaFailure } from "./wire-failure.ts";
import { requestSchemas } from "./wire-verbs.ts";

/** The runtime half of these declarations: a boundary checks a frame with
 * `checkSchema`, words the refusal with `firstFailure`, and reaches one verb's
 * own schema through the lookups below rather than indexing the tables with an
 * unchecked name. The check runs pi-schema's compiled closures over a TypeBox
 * declaration (`schema-check.ts`); `firstFailure` still reads TypeBox's error
 * list, because which failure is reported is a decision that module owns. */
export { checkSchema } from "./schema-check.ts";
export { firstFailure, type SchemaFailure, type SchemaFailureKind } from "./wire-failure.ts";
export * from "./wire-pushes.ts";
export * from "./wire-values.ts";
export * from "./wire-verbs.ts";

/** True for a verb the protocol declares a request for. */
export function isRequestVerb(verb: string): verb is keyof typeof requestSchemas {
	return Object.hasOwn(requestSchemas, verb);
}

/** The first reason `payload` is outside `verb`'s request schema, or null. The
 * name is checked first, so a caller that narrowed with `isRequestVerb` never
 * indexes the table with an undeclared verb. */
export function requestFailure(verb: keyof typeof requestSchemas, payload: unknown): SchemaFailure | null {
	return firstFailure(requestSchemas[verb], payload);
}
