// ============================================================================
// Document writes — the one place a write address and its `JsonValue` cast
// live.
//
// A producer publishes `PatchOp`s while the model holds precise types (`Status`
// and its fields, `Entry`), and the patch grammar addresses them by path string
// with `JsonValue` payloads. Written by hand at each call site, the address and
// the cast repeat, so an address is only as good as the string the producer
// remembered: a renamed status field still parses as a path, patches a place
// nothing reads, and no type error appears. `statusOp` derives both halves from
// `keyof Status`, so the field name and the value type cannot disagree, and a
// missing field fails to build.
//
// A constructor returns the op alone: the caller both applies it to the root it
// holds and publishes it, so it needs one value, not two derivations of one
// value. Nothing here copies or normalizes the payload — a patch is applied and
// published as the same value (ADR 08 §4).
//
// Browser-safe: no Node, no fs, no DOM.
// ============================================================================

import type { AddOp, Document, Entry, JsonValue, RemoveOp, ReplaceOp, Status } from "./contract.ts";
import { setAtPath } from "./document.ts";
import { entryPath, STATUS_PATH } from "./document-path.ts";

/** One status field write. `field` and `value` are tied by `keyof Status`, so
 * a misspelled or renamed field is a build error and a payload of the wrong
 * type cannot be addressed to a field that expects another. `undefined` is
 * excluded: an optional status field's absent state is not a value to publish,
 * and a `JsonValue` payload cannot carry it — a caller that means "this field
 * has no value" writes the field's own empty form (`null`, or an empty map). */
export function statusOp<K extends keyof Status>(field: K, value: Exclude<Status[K], undefined>): ReplaceOp {
	return { op: "replace", path: `${STATUS_PATH}/${field}`, value: value as unknown as JsonValue };
}

/** The apply half of a status write: the host holds the canonical Document and
 * publishes the same op it applied here, so the held root and the wire cannot
 * disagree about one field. */
export function applyStatus(document: Document, op: ReplaceOp): Document {
	return setAtPath(document, op.path, op.value);
}

/** The whole-status write: the initial sync installs every field at once, and
 * a client's first root is this value. */
export function statusReplaceAll(status: Status): ReplaceOp {
	return { op: "replace", path: STATUS_PATH, value: status as unknown as JsonValue };
}

/** Install one entry under its id: what a refresh of the entry list and an
 * initial sync both add. */
export function entryAddOp(entry: Entry): AddOp {
	return { op: "add", path: entryPath(entry.id), value: entry as unknown as JsonValue };
}

/** Drop one entry by id: a live form that never persisted, or an entry the
 * entry list no longer holds. */
export function entryRemoveOp(id: string): RemoveOp {
	return { op: "remove", path: entryPath(id) };
}
