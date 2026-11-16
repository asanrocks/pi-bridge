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

import type { AttachReply, JsonValue, PulledValue, PullReply, RpcReply, SessionRef } from "./types.ts";

/** Decode an attachment transition's reply: the address the host attached
 * this Connection to, and — for a creation — the operation id it attributed. */
export function decodeAttachReply(reply: RpcReply): AttachReply {
	if (!reply.ok) {
		return { id: reply.id, ok: false, error: typeof reply.error === "string" ? reply.error : undefined };
	}
	const session = decodeSessionRef(reply.session);
	const operationId = reply.operationId;
	if (operationId !== undefined && typeof operationId !== "string") {
		throw new Error("attachment reply carried a malformed operation id");
	}
	return operationId === undefined
		? { id: reply.id, ok: true, session }
		: { id: reply.id, ok: true, session, operationId };
}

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

/** The address a reply names: an attached Session carries one on every
 * successful transition, so a reply without a well-formed ref is a bug. */
function decodeSessionRef(value: JsonValue): SessionRef {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("attachment reply carried no session");
	}
	const { projectId, sessionId, stem } = value;
	if (typeof projectId !== "string" || typeof sessionId !== "string" || typeof stem !== "string") {
		throw new Error("attachment reply carried a malformed session");
	}
	return { projectId, sessionId, stem };
}
