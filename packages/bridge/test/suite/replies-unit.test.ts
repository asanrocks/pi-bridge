// Typed reply decoding: the client reads a verb's result as a value, so the
// shape is checked once at the boundary. A reply outside its contract is a bug
// in this repository (the daemon and the client ship together), and it must
// surface as a failure rather than as a bag the caller re-interprets.

import { describe, expect, it } from "vitest";
import { decodeNewSessionReply, decodeOpenSessionReply, decodePullReply, type RpcReply } from "../../src/core/index.ts";

function reply(fields: Record<string, unknown>): RpcReply {
	return { id: "r1", ok: true, ...fields } as RpcReply;
}

describe("decodePullReply", () => {
	it("reads the values and the attachment generation", () => {
		const decoded = decodePullReply(
			reply({
				values: [{ entryId: "e1", fieldPath: "/entries/e1/details", value: { code: "x" } }],
				generation: 7,
			}),
		);
		expect(decoded.generation).toBe(7);
		expect(decoded.values).toEqual([{ entryId: "e1", fieldPath: "/entries/e1/details", value: { code: "x" } }]);
		expect(decoded.ok).toBe(true);
	});

	it("keeps an explicit null value: an unfilled field, not an absent one", () => {
		const decoded = decodePullReply(
			reply({ values: [{ entryId: "e1", fieldPath: "/entries/e1/sections" }], generation: 1 }),
		);
		expect(decoded.values[0].value).toBeNull();
	});

	it("fails a reply with no attachment generation", () => {
		expect(() => decodePullReply(reply({ values: [] }))).toThrow(/attachment generation/);
	});

	it("fails a reply with no values array", () => {
		expect(() => decodePullReply(reply({ generation: 1 }))).toThrow(/no values/);
	});

	it("fails a value that is not an object", () => {
		expect(() => decodePullReply(reply({ values: ["nope"], generation: 1 }))).toThrow(/is not an object/);
	});

	it("fails a value that names no field", () => {
		expect(() => decodePullReply(reply({ values: [{ entryId: 1 }], generation: 1 }))).toThrow(/names no field/);
	});

	it("surfaces the daemon's reason for a refused pull", () => {
		expect(() => decodePullReply({ id: "r1", ok: false, error: "no session attached" })).toThrow(
			"no session attached",
		);
	});
});

describe("decodeOpenSessionReply", () => {
	const ref = { projectId: "proj", sessionId: "s1", stem: "a" };

	it("reads the address an open attached to", () => {
		expect(decodeOpenSessionReply(reply({ session: ref }))).toEqual({ id: "r1", ok: true, session: ref });
	});

	it("reads a refusal as the host stated it", () => {
		expect(decodeOpenSessionReply({ id: "r1", ok: false, error: "no such session" })).toEqual({
			id: "r1",
			ok: false,
			error: "no such session",
		});
	});

	it("fails a success with no address", () => {
		expect(() => decodeOpenSessionReply(reply({ session: null }))).toThrow(/no session/);
	});

	it("fails a success with an incomplete address", () => {
		expect(() => decodeOpenSessionReply(reply({ session: { projectId: "proj", stem: "a" } }))).toThrow(
			/malformed session/,
		);
	});
});

describe("decodeNewSessionReply", () => {
	const ref = { projectId: "proj", sessionId: "s1", stem: "a" };

	it("reads the address and the operation id it attributed", () => {
		expect(decodeNewSessionReply(reply({ session: ref, operationId: "op-1" }))).toEqual({
			id: "r1",
			ok: true,
			session: ref,
			operationId: "op-1",
		});
	});

	it("requires an operation id: the selection owner matches on it", () => {
		expect(() => decodeNewSessionReply(reply({ session: ref }))).toThrow(/operation id/);
		expect(() => decodeNewSessionReply(reply({ session: ref, operationId: "" }))).toThrow(/operation id/);
		expect(() => decodeNewSessionReply(reply({ session: ref, operationId: 7 }))).toThrow(/operation id/);
	});

	it("reads a refusal without demanding the operation id", () => {
		expect(decodeNewSessionReply({ id: "r1", ok: false, error: "refused" })).toEqual({
			id: "r1",
			ok: false,
			error: "refused",
		});
	});
});
