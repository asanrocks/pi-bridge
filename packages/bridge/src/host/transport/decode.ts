// ============================================================================
// decode — the browser socket's trust boundary: one parsed JSON frame in, one
// admitted request or a refusal out.
//
// A frame arrives from a page, so nothing about it is known until it is read
// here. The shapes are the protocol's own runtime schemas (`wire-verbs.ts`),
// so this file states no payload shape of its own: it looks the verb up, checks
// the frame, and words the refusal. Before that, every verb handler was its own
// trust boundary and this file re-checked each payload with `typeof`, a second
// copy of the types that no test could hold together with them.
//
// Three rules are deliberate.
//
//   - The frame is the declared shape, or it is refused. A property the
//     protocol does not name is an error rather than a field quietly dropped:
//     a handler can then rely on its message, and a client that sends a field
//     this daemon does not know hears about it instead of being silently
//     ignored.
//   - Validation precedes state. A malformed `prompt` on an unattached
//     Connection is refused as malformed ("Missing `text`") rather than as
//     unattached ("no session attached"): the frame is untrustworthy before it
//     is addressable, and a client that fixes its payload should not have to
//     guess which of two problems it will be told about next.
//   - Refusals keep the protocol's error vocabulary (`Missing `x``,
//     `Invalid `x``) because clients match on it. The words are stated here,
//     beside the schema that produced the failure, and `MISSING_FIELDS` is the
//     whole of the difference between the two: an address or an id that is
//     absent, empty, or the wrong kind is missing, not invalid.
//
// A frame with no usable `id` is discarded rather than refused: there is
// nothing to correlate an answer with.
// ============================================================================

import type { ClientMessage, Failure } from "../../core/index.ts";
import { failure, wireSchema } from "../../core/index.ts";

/** One failure in a checked frame, as the schema read it. */
type SchemaFailure = NonNullable<ReturnType<typeof wireSchema.requestFailure>>;

/** What one frame turned out to be.
 *
 * `discarded` is not a refusal: the frame named no request (`id` missing or
 * not a string), so no reply could be correlated with it. The Connection logs
 * it and drops it, which is what it did with unparseable bytes before. */
export type DecodedFrame =
	| { kind: "request"; msg: ClientMessage }
	| { kind: "refused"; id: string; failure: Failure }
	| { kind: "discarded"; failure: Failure };

/** Fields whose refusal reads "Missing `field`" whatever the reason: an
 * address, an id, or prose that is absent, empty, or the wrong kind is
 * missing. Every other failing field is "Invalid `field`". */
const MISSING_FIELDS: ReadonlySet<string> = new Set([
	"commit",
	"directory",
	"entryId",
	"label",
	"name",
	"operationId",
	"path",
	"prefix",
	"projectId",
	"stem",
	"text",
]);

/** Read one frame. `raw` is `JSON.parse` output. */
export function decodeClientFrame(raw: unknown): DecodedFrame {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { kind: "discarded", failure: invalid("frame is not a JSON object") };
	}
	const frame = raw as Record<string, unknown>;
	if (typeof frame.id !== "string" || frame.id === "") {
		return { kind: "discarded", failure: invalid("frame has no `id`") };
	}
	const refusal = decodeRequest(frame);
	return "failure" in refusal
		? { kind: "refused", id: frame.id, failure: refusal.failure }
		: { kind: "request", msg: refusal.msg };
}

/** One verb's payload, checked against the schema that declares it. The
 * correlation id is not part of any payload — the schemas exclude it — so it is
 * joined after the check rather than validated with the fields a handler reads. */
function decodeRequest(frame: Record<string, unknown>): { msg: ClientMessage } | { failure: Failure } {
	const verb = frame.verb;
	if (typeof verb !== "string" || !wireSchema.isRequestVerb(verb)) {
		return { failure: invalid(`Unknown verb: ${String(verb)}`) };
	}
	const payload = normalized(verb, frame);

	const failure = wireSchema.requestFailure(verb, withoutId(payload));
	if (failure !== null) return { failure: invalid(refusalWords(verb, failure)) };

	// The schema and the declared request type are one declaration (`contract.ts`
	// derives `RpcRequestBody` from this table); `requestFailure` just proved the
	// frame is the schema's shape, so this is the one assertion in the decoder.
	return { msg: { ...withoutId(payload), id: frame.id } as ClientMessage };
}

/** The frame was outside the protocol. Every refusal this file words is one:
 * the value the caller sent is wrong, and repeating it cannot succeed. */
function invalid(message: string): Failure {
	return failure("invalid", message);
}

/** The frame without its correlation id: the one field no request schema names. */
function withoutId(frame: Record<string, unknown>): Record<string, unknown> {
	const { id: _id, ...rest } = frame;
	return rest;
}

/** The one wire tolerance the decoder applies before checking: an `openSession`
 * cursor of `null` and an absent cursor both mean "no committed prefix", and
 * the request type states the absent form. */
function normalized(verb: string, frame: Record<string, unknown>): Record<string, unknown> {
	if (verb !== "openSession" || frame.cursor !== null) return frame;
	const { cursor: _cursor, ...rest } = frame;
	return rest;
}

/** The words a client matches on for one failure. */
function refusalWords(verb: string, failure: SchemaFailure): string {
	const field = failure.path.split(/[.[]/, 1)[0] ?? "";
	if (failure.kind === "unexpected") return `Unexpected \`${failure.path}\``;
	// The diff's two states are one fact: a directive that names neither is not
	// a directive, so the refusal names both rather than the first it saw.
	if (verb === "gitDiff" && (field === "old" || field === "new")) return "Missing diff states";
	if (verb === "pull" && field === "requests") {
		// The array itself is what the verb needs; a malformed item is a different
		// mistake, and a client that sent one item right knows the shape.
		return failure.path === "requests" ? "Missing `requests` array" : "Invalid `requests`";
	}
	if (verb === "compact" && field === "customInstructions" && failure.keyword === "maxLength") {
		return "`customInstructions` is too long";
	}
	if (verb === "setPinnedModels" && field === "models" && failure.keyword === "maxItems") {
		return "Too many pinned models";
	}
	return MISSING_FIELDS.has(field) ? `Missing \`${field}\`` : `Invalid \`${field}\``;
}
