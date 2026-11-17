// ============================================================================
// DocumentMirror — the client's replica of one Document.
//
// The mirror applies an authoritative initial sync (replace or cursor delta)
// and the live patches of the attachment that sync established. It records
// that attachment's generation so a frame from another attachment is dropped
// before it can alter the replica; a cache seed leaves the generation unset,
// so no live frame applies until an initial sync arrives. Lazy demand is
// declared here (`needsPull`) and filled through the same immutable path
// update as any patch.
// ============================================================================

import type { Document, PatchOp } from "../document/contract.ts";
import { applyPatch, entryIdOf, getAtPath, setAtPath } from "../document/index.ts";
import type { PulledValue, PullRequestItem } from "../protocol/contract.ts";

export class DocumentMirror {
	/** The local mirror. Never authoritative — replaced on reconnect. */
	document: Document;

	/** Monotonic revision of this mirror's document. Advanced by a wholesale
	 * `applyReplace` and by any patch that replaces an entry root an earlier
	 * revision had already installed. Structural identity (paths, block
	 * counts, text lengths) cannot see a same-id replacement that differs
	 * only in content those never read, so consumers gate re-projection on
	 * the revision instead. */
	revision = 0;

	private _generation: number | null = null;

	constructor(document?: Document) {
		this.document = document ?? emptyMirror();
	}

	/** The attachment generation of the last address-bearing frame applied
	 * (architecture.md §7): the observation stream this mirror currently replicates.
	 * Null before one arrives (a seeded cache mirror). Live frames are
	 * admitted only while they match it — see BridgeClient's ingestion rule. */
	get generation(): number | null {
		return this._generation;
	}

	/** Record the attachment generation an address-bearing frame (an initial
	 * sync) carries. Direct document applications (candidate promotion, cache
	 * seeding) leave it unchanged: they replicate the same stream. */
	setGeneration(generation: number): void {
		this._generation = generation;
	}

	/**
	 * Replace the entire document with a server snapshot (Replace push).
	 * Called on connect, reconnect, and session switch.
	 * Reassigns the root — consumers holding the old reference see it stale.
	 */
	applyReplace(snapshot: Document): void {
		this.document = snapshot;
		this.revision++;
	}

	/**
	 * Apply an incremental patch batch from the server.
	 * Produces a new Document root; replaces the mirror reference.
	 * Each Patch is an atomic transaction.
	 */
	applyPatch(ops: PatchOp[]): void {
		for (const op of ops) {
			if (op.op !== "add" && op.op !== "replace") continue;
			const entryId = entryIdOf(op.path);
			if (entryId !== null && this.document.entries[entryId] !== undefined) this.revision++;
		}
		this.document = applyPatch(this.document, ops);
	}

	/**
	 * Given a set of lazy field paths the UI needs to display,
	 * return the subset that are still `null` (not yet fetched).
	 *
	 * Call this before sending a PullRequest to the server.
	 * Paths already populated are filtered out — no redundant pulls.
	 */
	needsPull(pending: PullRequestItem[]): PullRequestItem[] {
		return pending.filter((w) => {
			const value = getAtPath(this.document, w.fieldPath);
			return value === null || value === undefined;
		});
	}

	/**
	 * Merge pull response values into the document.
	 * Produces a new Document root with each field set; replaces the mirror.
	 */
	ingestPullResponse(values: readonly PulledValue[]): void {
		this.document = values.reduce((doc, v) => setAtPath(doc, v.fieldPath, v.value), this.document);
	}
}

const emptyMirror = (): Document => ({
	status: {
		leafId: null,
		name: "",
		model: { provider: "", modelId: "" },
		thinkingLevel: "off",
		isStreaming: false,
		isCompacting: false,
		stats: {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: { total: 0 },
			messages: 0,
		},
		contextUsage: null,
		pendingSteer: [],
		inFlightTools: {},
	},
	entries: {},
});
