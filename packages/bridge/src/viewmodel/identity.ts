// ============================================================================
// identity — structural and content keys for the projected leaf path.
//
// One walk per key; the web client's projection cache and the renderer's
// scroll decisions read these instead of re-walking the document.
// ============================================================================

import type { Document, Entry } from "../core/document/contract.ts";
import { isEntrySealed } from "../core/document/index.ts";

// ============================================================================
// View-leaf override (web peek)
// ============================================================================

/** Effective leaf for a projection: the override when it resolves to a known
 * entry, the live leaf otherwise. `null`/`undefined` override = follow live. */
export function resolveViewLeaf(doc: Document, viewLeafId: string | null | undefined): string | null {
	if (viewLeafId === null || viewLeafId === undefined) return doc.status.leafId;
	return doc.entries[viewLeafId] ? viewLeafId : doc.status.leafId;
}

/** Deepest entry on both the live path and the rendered path — where a peek
 * diverged from live. Walks the live path into a set, then the rendered path
 * leaf→root; the first live hit is the deepest shared entry. */
export function computeForkPoint(doc: Document, viewLeafId: string): string | null {
	const live = new Set<string>();
	let cursor = doc.status.leafId;
	while (cursor) {
		live.add(cursor);
		cursor = doc.entries[cursor]?.parentId ?? null;
	}
	cursor = viewLeafId;
	while (cursor) {
		if (live.has(cursor)) return cursor;
		cursor = doc.entries[cursor]?.parentId ?? null;
	}
	return null; // disjoint paths — impossible in one session tree, defensive
}

// ============================================================================
// Leaf-path projection
// ============================================================================

export function projectLeafPath(doc: Document, viewLeafId?: string | null): Entry[] {
	const path: Entry[] = [];
	let cursor: string | null = resolveViewLeaf(doc, viewLeafId);
	while (cursor) {
		const entry = doc.entries[cursor];
		if (!entry) break;
		path.push(entry);
		cursor = entry.parentId;
	}
	path.reverse();
	return path;
}

// ============================================================================
// Leaf-path identity — single source of truth for the path-structure string.
// useViewModel (web client) uses it for the path portion of the VM cache
// key (pre-compute, to skip computeViewModel when nothing structural moved); ConversationArea reads the
// same value post-compute via vm.pathKey, avoiding a render-time getStore()
// reach-in and a second walk of the path.
// ============================================================================

/**
 * Structural identity of the leaf path: `pathIds::provCounts`.
 * - `pathIds` are leaf->root entry ids, stable across recomputations of the
 *   ViewModel, so key equality holds across recomputations.
 * - `provCounts` are content-block counts for unsealed entries on the path;
 *   they change as streaming assistant messages append blocks.
 */
export function leafPathKey(doc: Document, viewLeafId?: string | null): string {
	const entries = doc.entries;
	const pathIds: string[] = [];
	let cursor: string | null = resolveViewLeaf(doc, viewLeafId);
	while (cursor) {
		const entry = entries[cursor];
		if (!entry) break;
		pathIds.push(cursor);
		cursor = entry.parentId;
	}
	const provCounts = pathIds
		.filter((id) => !isEntrySealed(entries[id]))
		.map((id) => {
			const e = entries[id];
			return e && "content" in e && Array.isArray(e.content) ? e.content.length : 0;
		})
		.join(",");
	return `${pathIds.join("|")}::${provCounts}`;
}

/**
 * Content-delta identity of the leaf entry: per-block text/thinking field
 * lengths. Complements `leafPathKey` (block counts) by capturing intra-block
 * streaming growth — `text_delta` and `thinking_delta` patch a field within
 * an existing block, so the block count (and thus `pathKey`) is unchanged
 * even though content is actively streaming. `text` is wire-eager; `thinking`
 * is lazy but live-subscribed on in-flight entries. Tool arguments/results are
 * excluded so lazy pulls and expand toggles don't trip the auto-scroll.
 * The renderer gates this with `isStreaming` so completed-turn lazy pulls of
 * `thinking` (which also change this key) stay excluded.
 */
export function leafStreamingKey(
	doc: Document,
	viewLeafId?: string | null,
	expandedActions?: ReadonlySet<string>,
): string {
	const leafId = resolveViewLeaf(doc, viewLeafId);
	if (!leafId) return "";
	const entry = doc.entries[leafId];
	if (!entry || entry.kind !== "message") return "";
	return entry.content
		.map((b, i) => {
			if (b.type === "text") return `t${b.text.length}`;
			if (b.type === "thinking") {
				const text = b.thinking ?? "";
				// Collapsed thinking renders as a single clamped line whose text
				// ThinkActionView selects from the store directly. Cap its
				// streaming key at empty (k0) vs non-empty (k1) so subsequent
				// thinking_delta frames neither invalidate the ViewModel cache nor
				// trigger auto-scroll while collapsed.
				if (expandedActions && !expandedActions.has(`${leafId}:b${i}`)) {
					return `k${text.length > 0 ? 1 : 0}`;
				}
				return `k${text.length}`;
			}
			return "x"; // tool call — args stream via deltas but are lazy; height stays put
		})
		.join("|");
}

/**
 * Readable-text identity of the leaf path: per-entry text length for user and
 * assistant `text` blocks only — thinking, tool calls, and images are
 * excluded. Distinct from {@link leafPathKey} (fires on any new block,
 * including thinking/tool calls) and {@link leafStreamingKey} (fires on
 * thinking growth too).
 *
 * Walks leaf->root and joins `id:len` for entries that carry text, so a new
 * user message (id appears) and assistant text growth (len rises) both change
 * it. Entries with no text yet are omitted, so an assistant entry that opens
 * with a thinking or tool block does not change the key until its first text
 * block lands.
 */
export function leafTextKey(doc: Document, viewLeafId?: string | null): string {
	const parts: string[] = [];
	let cursor: string | null = resolveViewLeaf(doc, viewLeafId);
	while (cursor) {
		const entry = doc.entries[cursor];
		if (!entry) break;
		if (entry.kind === "message") {
			let len = 0;
			for (const block of entry.content) {
				if (block.type === "text") len += block.text.length;
			}
			if (len > 0) parts.push(`${entry.id}:${len}`);
		}
		cursor = entry.parentId;
	}
	return parts.join("|");
}

/**
 * Full cache key for the store→ViewModel projection (see useViewModel in
 * the web client): `leafPathKey` + `leafStreamingKey` (structural identity)
 * plus the status fields that gate re-projection on non-structural state
 * changes, plus the external inputs that are not part of the Document
 * (`scope` — the current session stem, so a session switch re-projects even
 * onto an identical document; `pullTick`, so lazy-pull ingests re-project;
 * `modelsKey` — the model catalogue identity, since the context percentage
 * is computed against each model's context window; and `docRevision` — the
 * mirror revision, which advances on wholesale replaces and same-id
 * entry-root replacements whose content the structural keys cannot see; and
 * `authoritative` — the document-confirmation flag, which gates the ADR 16
 * recovery derivation, so a provisional→confirmed flip re-projects even
 * when every structural input is unchanged).
 * `viewLeafId` is the rendered-leaf override (web peek): it must be in the key
 * or a peek/un-peek over an unchanged document would hit a stale cache entry.
 * Keeping this beside leafPathKey/leafStreamingKey means a new input that
 * affects the projection gets added in one place, next to the code that reads
 * it, instead of in a hand-maintained list in a component.
 */
export function viewModelCacheKey(
	doc: Document,
	scope: string | null,
	pullTick: number,
	viewLeafId?: string | null,
	modelsKey?: string,
	docRevision?: number,
	authoritative?: boolean,
	expandedActions?: ReadonlySet<string>,
): string {
	const status = doc.status;
	return [
		leafPathKey(doc),
		leafStreamingKey(doc, viewLeafId, expandedActions),
		status.name,
		`${status.model.provider}/${status.model.modelId}`,
		status.thinkingLevel,
		String(status.isStreaming),
		String(status.isCompacting),
		String(scope),
		String(pullTick),
		String(JSON.stringify(status.contextUsage)),
		// Normalized so null (explicit follow-live) and undefined (no override)
		// share one key — they resolve to the same projection. Entry ids are
		// never empty strings, so "" unambiguously means "following live".
		viewLeafId ?? "",
		modelsKey ?? "",
		String(docRevision ?? 0),
		String(authoritative ?? true),
	].join("::");
}
