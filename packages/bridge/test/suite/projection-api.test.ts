// ============================================================================
// Public projection API: the compile-time shape the host and sync rely on.
// The negative assertion pins that the old state-free event call is gone.
// ============================================================================

import { describe, expect, it } from "vitest";
import {
	createEntryProjection,
	createProjectionView,
	type Document,
	type EntryProjection,
	initFromEntries,
	type PersistedEntry,
	type ProjectionView,
} from "../../src/core/index.ts";

describe("projection API", () => {
	it("partitions a document and keeps persisted entries in file order", () => {
		const doc = initFromEntries([]);
		const view: ProjectionView = createProjectionView(doc);
		expect(view.document).toBe(doc);
		expect(view.persisted).toEqual([]);
		expect(view.live).toEqual([]);

		const projection: EntryProjection = createEntryProjection();
		const oldCallShape = (p: EntryProjection, d: Document) => {
			// @ts-expect-error the projection owns the document: a state-free event
			// call cannot update the live set or protect a sealed entry
			p.applyEvent(d);
		};
		expect(oldCallShape).toBeTypeOf("function");
		expect(projection.position).toBe(0);
	});

	it("types the persisted partition with its required position", () => {
		const view = createProjectionView(initFromEntries([]));
		const persisted: PersistedEntry | undefined = view.persisted[0];
		if (persisted !== undefined) {
			const ord: number = persisted.ord;
			expect(ord).toBeGreaterThanOrEqual(0);
		}
	});
});
