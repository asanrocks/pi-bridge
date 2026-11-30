// ============================================================================
// Wire failure — the first reason a checked value is outside its schema.
//
// A schema answers yes or no; a boundary that refuses a frame has to say what
// it refused. `firstFailure` is that read: one failure, chosen in a fixed
// order, rendered as a path a message can name (`sessions[0].messageCount`).
//
// A frame can be wrong in more than one way, so which failure is reported is a
// decision, not an accident. It is the *earliest declared property* that fails,
// whatever kind of failure it is: an object schema's property order is the
// protocol's field order, and a client fixing one field at a time wants the
// first one it would read. Two kinds sit outside that order:
//
//   - a property the shape does not declare is reported last, so a frame is
//     never told about a stray key while a declared field is also wrong;
//   - a schema that is not a single object (a reply's success/refusal union)
//     has no declared order, so its first failure stands.
//
// The words stay with the boundary that refuses (the socket's "Missing `x`",
// the client's "carried no x"): this module reports the fact, not the prose.
// ============================================================================

import type { TSchema } from "typebox";
import { Errors } from "typebox/value";

/** Why a value is outside its schema. */
export type SchemaFailureKind =
	/** A property the shape requires is absent. */
	| "missing"
	/** A property the shape does not declare is present. */
	| "unexpected"
	/** A present value is not the declared type, bound, or member. */
	| "invalid";

export interface SchemaFailure {
	readonly kind: SchemaFailureKind;
	/** The failing path as a message names it: `projectId`, `images[0].data`. */
	readonly path: string;
	/** The JSON Schema keyword that failed, for a boundary that words special
	 * cases differently (`maxLength`, `maxItems`). */
	readonly keyword: string;
}

/** One failure in one checked value, or null when the value conforms. */
export function firstFailure(schema: TSchema, value: unknown): SchemaFailure | null {
	const errors = Errors(schema, value);
	if (errors.length === 0) return null;

	const order = declaredOrder(schema);
	let chosen: { failure: SchemaFailure; rank: number } | null = null;
	for (const error of errors) {
		const read = readError(error);
		const rank = order.get(read.path.split(/[.[]/, 1)[0] ?? "") ?? Number.POSITIVE_INFINITY;
		if (chosen === null || rank < chosen.rank) chosen = { failure: read, rank };
	}
	return chosen === null ? null : chosen.failure;
}

/** One error as the fact a boundary words. The path is always rendered from the
 * root of the checked value: a nested object's failure names the field a caller
 * sent (`images[0].data`), not the sub-schema's local view of it. */
function readError(error: {
	readonly keyword: string;
	readonly instancePath: string;
	readonly params: Readonly<Record<string, unknown>>;
}): SchemaFailure {
	if (error.keyword === "required") {
		const names = error.params.requiredProperties;
		const name = Array.isArray(names) && typeof names[0] === "string" ? names[0] : "";
		return { kind: "missing", path: pathOf(error.instancePath, name), keyword: error.keyword };
	}
	if (error.keyword === "additionalProperties" || error.keyword === "boolean") {
		// An `additionalProperties: false` failure is reported twice: once by the
		// closed object (with the stray names), and once by the `false` schema at
		// the stray key's own path. The second form is what names the key.
		const names = error.params.additionalProperties;
		const named = Array.isArray(names) && typeof names[0] === "string" ? names[0] : "";
		return {
			kind: "unexpected",
			path:
				error.keyword === "boolean"
					? renderPath(error.instancePath)
					: named !== ""
						? pathOf(error.instancePath, named)
						: renderPath(error.instancePath),
			keyword: "additionalProperties",
		};
	}
	return { kind: "invalid", path: renderPath(error.instancePath), keyword: error.keyword };
}

/** A JSON Pointer with one more key appended. */
function pathOf(parent: string, key: string): string {
	if (key === "") return renderPath(parent);
	return renderPath(`${parent}/${key}`);
}

/** An object schema's property order, indexed. A union has none. */
function declaredOrder(schema: TSchema): Map<string, number> {
	const properties = (schema as { properties?: unknown }).properties;
	if (properties === null || typeof properties !== "object" || Array.isArray(properties)) return new Map();
	return new Map(Object.keys(properties).map((name, index) => [name, index]));
}

/** A JSON Pointer as a message path: `/sessions/0/messageCount` becomes
 * `sessions[0].messageCount`. */
function renderPath(pointer: string): string {
	const parts = pointer.split("/").slice(1);
	let rendered = "";
	for (const part of parts) {
		const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
		if (/^\d+$/.test(key)) rendered += `[${key}]`;
		else rendered += rendered === "" ? key : `.${key}`;
	}
	return rendered;
}
