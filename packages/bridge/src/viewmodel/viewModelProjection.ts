// ============================================================================
// viewModelProjection — one instance-owned cache for the Document projection.
//
// The store writes on every streaming flush; re-running the projection each
// time would dominate the render path. This owner computes the full input key,
// returns the previous result when it is unchanged, and otherwise reuses
// unchanged turn/block references through computeViewModel. The cache lives in
// the instance; there is no module-level state.
// ============================================================================

import type { ModelInfo } from "../core/protocol/contract.ts";
import type { ViewModel, ViewModelProjection, ViewModelProjectionInput } from "./contract.ts";
import { viewModelCacheKey } from "./identity.ts";
import { computeViewModel } from "./projection.ts";

/** Build one projection owner. All reuse state belongs to the returned
 * instance and is discarded with it. */
export function createViewModelProjection(): ViewModelProjection {
	let cached: { key: string; vm: ViewModel } | null = null;
	// The catalogue is same-host data, immutable by convention: its array
	// identity is the cache key, so a document-only flush never re-enumerates
	// it. A new catalogue reference gets its own entry.
	const catalogKeys = new WeakMap<readonly ModelInfo[], string>();

	const catalogKey = (models: readonly ModelInfo[]): string => {
		let key = catalogKeys.get(models);
		if (key === undefined) {
			// Context window affects the context percentage as well as model identity.
			key = models.map((model) => `${model.provider}/${model.id}:${model.contextWindow ?? 0}`).join(",");
			catalogKeys.set(models, key);
		}
		return key;
	};

	return {
		project(input: ViewModelProjectionInput) {
			const key = viewModelCacheKey(
				input.document,
				input.scope,
				input.pullTick,
				input.viewLeafId,
				catalogKey(input.models),
				input.revision,
				input.authoritative,
				input.expandedActions,
			);
			if (cached?.key === key) return cached.vm;

			const vm = computeViewModel(
				{
					document: input.document,
					models: input.models,
					viewLeafId: input.viewLeafId,
					authoritative: input.authoritative,
					expandedActions: input.expandedActions,
				},
				cached?.vm,
			);
			cached = { key, vm };
			return vm;
		},
	};
}
