// ============================================================================
// useViewModel — the store adapter for the ViewModel component.
//
// The projection cache and the previous-ViewModel reuse belong to the
// component (`createViewModelProjection`): this hook only selects the typed
// inputs the projection declares — document, model catalogue, revision,
// scope, pull tick, authority, rendered leaf, and expanded thinking — and
// returns the instance's ViewModel. It builds no cache key and tracks no
// previous VM of its own.
//
// Selects the whole document rather than per-field slices: every flush
// replaces the document (applyReplace), and entries change on every flush that
// matters, so a field-level split cannot skip renders here — it only forces
// the caller to reassemble the Document by hand.
// ============================================================================

import { useMemo, useRef } from "react";
import type { ViewModel, ViewModelProjection, ViewModelProjectionInput } from "../../../../src/viewmodel/index.ts";
import { createViewModelProjection } from "../../../../src/viewmodel/index.ts";
import { useStore } from "./store.tsx";

export function useViewModel(): ViewModel {
	const document = useStore((s) => s.document);
	const models = useStore((s) => s.models);
	const scope = useStore((s) => s.currentStem);
	const pullTick = useStore((s) => s.pullTick);
	// Document revision: same-id content replacements are invisible to the
	// structural part of the key, so the revision is a declared input.
	const revision = useStore((s) => s.docRevision);
	// Wire confirmation (loading tri-state): gates the ADR 16 recovery
	// derivation — an unconfirmed document (cache paint, staged navigate) is
	// not a claim about the server's tail.
	const authoritative = useStore((s) => s.docAuthority === "authoritative");
	// Rendered-leaf override (peek). `null` follows the live leaf; the
	// projection keys it, so peek/un-peek re-projects.
	const viewLeafId = useStore((s) => s.renderLeafId);
	// Expanded thinking keys on the rendered leaf entry only: a collapsed
	// thinking block caps its streaming identity at empty vs. non-empty, so
	// thinking_delta churn neither re-projects the ViewModel nor trips
	// auto-scroll while collapsed. Scoped to the leaf entry's thinking blocks
	// so expanding a tool card or an earlier turn's block never invalidates
	// the projection.
	const leafThinkingExpandedKey = useStore((s) => {
		const leafId = s.renderLeafId ?? s.document.status.leafId;
		const entry = leafId ? s.document.entries[leafId] : undefined;
		if (!entry || entry.kind !== "message") return "";
		let out = "";
		for (let i = 0; i < entry.content.length; i++) {
			if (entry.content[i]?.type === "thinking") {
				const key = `${leafId}:b${i}`;
				if (s.expandedActions.has(key)) out += `${out ? "|" : ""}${key}`;
			}
		}
		return out;
	});
	const expandedActions = useMemo(
		() => new Set(leafThinkingExpandedKey ? leafThinkingExpandedKey.split("|") : []),
		[leafThinkingExpandedKey],
	);

	const projectionRef = useRef<ViewModelProjection | null>(null);
	if (projectionRef.current === null) projectionRef.current = createViewModelProjection();
	const projection = projectionRef.current;

	const input = useMemo<ViewModelProjectionInput>(
		() => ({
			document,
			models,
			revision,
			scope,
			pullTick,
			viewLeafId,
			authoritative,
			expandedActions,
		}),
		[document, models, revision, scope, pullTick, viewLeafId, authoritative, expandedActions],
	);

	return useMemo(() => projection.project(input), [projection, input]);
}
