// ============================================================================
// Typed reply decoding — the client's trust boundary for the RPC replies it
// reads as values.
//
// A reply crosses the wire as a JSON object and arrives as the loose
// `RpcReply` envelope every verb shares. The verbs whose result the client
// consumes as a value are decoded once, here, so no call site re-reads a
// generic bag and re-asserts its shape. A shape outside the contract throws:
// the daemon and the client ship together, so it is a bug in this repository,
// and the caller's error path is where it should surface.
// ============================================================================

import type { JsonValue, PulledValue, PullReply, RpcReply } from "./types.ts";

/** Decode a `pull` reply into its values and the attachment generation they
 * describe. */
export function decodePullReply(reply: RpcReply): PullReply {
	if (!reply.ok) throw new Error(typeof reply.error === "string" ? reply.error : "pull failed");
	const generation = reply.generation;
	if (typeof generation !== "number") {
		throw new Error("pull reply carried no attachment generation");
	}
	const raw = reply.values;
	if (!Array.isArray(raw)) throw new Error("pull reply carried no values");
	const values = raw.map((item, index) => decodePulledValue(item, index));
	return { id: reply.id, ok: true, values, generation };
}

function decodePulledValue(item: JsonValue, index: number): PulledValue {
	if (item === null || typeof item !== "object" || Array.isArray(item)) {
		throw new Error(`pull reply value ${index} is not an object`);
	}
	const { entryId, fieldPath, value } = item;
	if (typeof entryId !== "string" || typeof fieldPath !== "string") {
		throw new Error(`pull reply value ${index} names no field`);
	}
	return { entryId, fieldPath, value: value ?? null };
}
