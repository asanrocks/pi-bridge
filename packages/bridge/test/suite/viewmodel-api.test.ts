// ============================================================================
// ViewModel public API: the explicit projection inputs and the boundary.
//
// The compile-time assertions are the check: an input must name its document
// and model catalogue, an unknown extra field is rejected, and implementation
// helpers are not reachable from the public entry.
// ============================================================================

import { describe, expect, it } from "vitest";
import { initFromEntries } from "../../src/core/index.ts";
// @ts-expect-error identity helpers belong to the private implementation
import type { computeForkPoint } from "../../src/viewmodel/index.ts";
import { computeViewModel, type ViewModelInput } from "../../src/viewmodel/index.ts";

type _InternalNotExported = computeForkPoint;

describe("ViewModel API", () => {
	it("requires the document and model catalogue explicitly", () => {
		const document = initFromEntries([]);
		const input: ViewModelInput = { document, models: [] };

		// @ts-expect-error a projection without its document is not expressible
		const withoutDocument: ViewModelInput = { models: [] };
		// @ts-expect-error a projection without its model catalogue is not expressible
		const withoutModels: ViewModelInput = { document };
		// @ts-expect-error the store is not a projection input; it enters as values
		const withStore: ViewModelInput = { document, models: [], store: {} };

		const vm = computeViewModel(input);
		expect(vm.leafEntryId).toBeNull();
		expect(vm.turns).toEqual([]);
		expect("document" in withoutDocument).toBe(false);
		expect("models" in withoutModels).toBe(false);
		expect("store" in withStore).toBe(true);
	});

	it("keeps the rendered leaf, authority, and expansion explicit", () => {
		const document = initFromEntries([]);
		const input: ViewModelInput = {
			document,
			models: [],
			viewLeafId: null,
			authoritative: false,
			expandedActions: new Set<string>(),
		};

		expect(computeViewModel(input).leafEntryId).toBeNull();
	});
});
