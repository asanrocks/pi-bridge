// ============================================================================
// Schema check — the engine behind every runtime schema in the wire contract.
//
// The declarations stay TypeBox (`wire-values.ts`, `wire-verbs.ts`,
// `wire-pushes.ts`, and the Worker's own `worker-schema.ts`): they are plain
// JSON Schema, and the values are derived from them with `Static`. What a
// boundary runs is this module. `typebox/value`'s `Check` walks a schema on
// every frame, and the client checks one push per publication on its own
// thread, so a bulk `replace` and a chatty patch stream both pay the walk.
// pi-schema compiles the same JSON Schema into closures once, which is the
// difference measured by replaying a recorded session: all 209,942 frames
// admit identically, and 20,000 of them check in ~24 ms where `Check` needs
// ~26 s. A `replace` of the largest recorded document (4,398 entries) drops
// from 2.9 s to 3.4 ms, and a typical patch from ~1.9 ms to ~3 µs — the first
// of those was a multi-second stall on the client's thread at every attach.
//
// Compilation is lazy and keyed by the schema object itself: a schema is a
// module-level constant at every call site, so identity is the key, and a
// declaration a run never checks costs nothing. `compile` throws on a schema it
// cannot represent, so a malformed declaration surfaces as a failed check at
// the boundary that admits the frame, never as an admitted value.
// ============================================================================

import { compile, type Validator } from "@earendil-works/pi-schema";
import type { Static, TSchema } from "typebox";

/** One compiled validator per schema object a boundary has checked. */
const validators = new WeakMap<TSchema, Validator<unknown>>();

/** Whether `value` conforms to `schema`. The first call compiles the schema;
 * every later call reuses the closures compiled for that same object. The
 * `const` type parameter keeps the narrowing `Check` gave a caller, so a
 * boundary's admitted read of a frame is declared exactly as before. */
export function checkSchema<const T extends TSchema>(schema: T, value: unknown): value is Static<T> {
	let validator = validators.get(schema);
	if (validator === undefined) {
		validator = compile(schema as object);
		validators.set(schema, validator);
	}
	return validator.check(value);
}
