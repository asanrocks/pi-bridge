// ============================================================================
// Session publication — the canonical Document and its one publication boundary.
//
// This is the half of the Session runtime that is not pi: it holds the canonical
// Document, folds pi's events and authoritative entry list into it, derives the
// status fields the entry list cannot supply, and fans one patch out to every
// attached observer. `manager.ts` keeps the execution side — the pi runtime, its
// verbs, recovery, and disposal — and reaches this owner for every Document
// write and every publication decision. `activity.ts` owns the interpretation of
// pi's event stream; this owner holds the state it is interpreted against.
//
// Everything the owner reads from pi enters through `SessionPublicationSource`
// (one entry-list read and one status sample), so the boundary is exercised
// without a pi runtime. Two rules come from `host/runtime.md`'s Session runtime
// section and are the reason this is one module rather than helpers on the
// Manager:
//
//   - **One event, one patch.** The projection's transition and the operations
//     the caller derives from the same event are applied to the held root and
//     published together, so a mirror never sees the projection without them.
//   - **The entry list is authoritative, an event payload is a hint.** Every
//     publication path funnels through `refresh`, which installs entries from
//     pi's list in file order; an event only names the item in flight.
//
// `refresh` is the only place that publishes state the caller did not hand it:
// attach, settle boundaries, and the Manager's own verbs funnel through it, which
// is why a silent append (a label) reaches clients without an event of its own.
// ============================================================================

import {
	applyPatch,
	buildInitialSync,
	type ContextUsage,
	computeRecoverableTurn,
	createEntryProjection,
	createProjectionView,
	type Document,
	type EntrySnapshot,
	initFromEntries,
	type ModelRef,
	type Patch,
	type PatchOp,
	type PrefixCursor,
	type RecoverableTurnKind,
	type SessionLifecycleEvent,
	type SessionRef,
	statusOp,
} from "../../core/index.ts";
import type { SessionObserver, Settlement } from "./contract.ts";

/** What the publication owner reads from pi. Both members are the caller's
 * adapter over its runtime: one authoritative entry read and one status
 * sample. */
export interface SessionPublicationSource {
	/** The appended authoritative entries from `from` (pi's
	 * `SessionManager.readEntries`), or a wholesale replacement when the list
	 * version moved. */
	readEntries(from: number): EntrySnapshot;
	/** The status fields the entry list cannot supply. `usage` asks for the
	 * context sample, which costs a full session projection in pi, so it is
	 * requested only at boundaries where it can have moved. An omitted
	 * `contextUsage` means "not sampled". */
	status(usage: boolean): SessionStatusFacts;
}

/** One status sample: what the runtime holds now, not what the Document says. */
export interface SessionStatusFacts {
	readonly model?: ModelRef;
	readonly thinkingLevel?: string;
	readonly contextUsage?: ContextUsage | null;
}

export interface PublicationRefreshOptions {
	/** pi proves no further persistence will happen at this boundary, so live
	 * forms without an authoritative entry are dropped. The caller gates this
	 * on its own execution state (an in-flight recovery continuation keeps its
	 * live forms). */
	readonly settle?: boolean;
	/** Publish the patch. False installs the state for the caller's next
	 * publication instead (bootstrap). */
	readonly emit?: boolean;
	/** Sample context usage: pi derives it from a full session projection, so
	 * it is sampled at attach and settle boundaries, never per token. */
	readonly usage?: boolean;
}

export interface SessionPublication {
	/** The canonical Document: the held root every patch is derived from. */
	readonly document: Document;
	/** Fold one pi event in and publish it as one patch. `collect` runs after
	 * the projection's transition and before publication, so operations the
	 * caller derived from the same event (the activity owner's status plan)
	 * land in the same patch and the same held root. */
	foldEvent(event: SessionLifecycleEvent, collect?: (install: (ops: readonly PatchOp[]) => void) => void): void;
	/** Install operations into the held root without publishing: state a later
	 * publication carries (the attach anchors, whose elapsed the fresh snapshot
	 * needs and live clients tick themselves). */
	install(ops: readonly PatchOp[]): void;
	/** Install and publish in one patch. An empty list publishes nothing. */
	publish(ops: readonly PatchOp[]): void;
	/** The one refresh boundary (host/runtime.md §Session runtime): merge pi's
	 * entry list and status into the held root and publish what changed. */
	refresh(options?: PublicationRefreshOptions): Patch | null;
	/** One live-patch listener. Returns unsubscribe. */
	onPatch(listener: (patch: Patch) => void): () => void;
	/** One settlement listener, fired by `notifySettled` with the boundary the
	 * caller derived. Returns unsubscribe. */
	onSettled(listener: (settlement: Settlement) => void): () => void;
	/** Relay a settlement the caller derived from an event or a recovery run. */
	notifySettled(settlement: Settlement): void;
	/** Attach one observer: a publication boundary first, then exactly one
	 * initial-sync frame for the new handle (core/sync.md §Convergence rules).
	 * The refresh runs before registration, so the new handle receives the same
	 * state once, as its initial sync, rather than a live patch. */
	addConnection(handle: SessionObserver, ref: SessionRef, cursor?: PrefixCursor | null): void;
	/** Detach one observer. Idempotent. */
	removeConnection(handle: SessionObserver): void;
}

export interface SessionPublicationOptions {
	readonly source: SessionPublicationSource;
}

export function createSessionPublication(options: SessionPublicationOptions): SessionPublication {
	const { source } = options;
	const projection = createEntryProjection();
	const patchListeners = new Set<(patch: Patch) => void>();
	const settledListeners = new Set<(settlement: Settlement) => void>();
	const connectionHandles = new Set<SessionObserver>();
	/** The held root: every publication is a patch against this value. */
	let document: Document = initFromEntries([]);

	const emitPatch = (patch: Patch): void => {
		for (const listener of patchListeners) listener(patch);
		for (const handle of connectionHandles) handle.onPatch(patch);
	};

	const install = (ops: readonly PatchOp[]): void => {
		if (ops.length === 0) return;
		document = applyPatch(document, [...ops]);
	};

	/** The recovery kind of the current leaf path's tail (ADR 16), re-derived
	 * at every settle boundary so the affordance describes the path a client is
	 * about to see. */
	const recoverableKindOf = (doc: Document): RecoverableTurnKind | null => computeRecoverableTurn(doc)?.kind ?? null;

	const refresh = (refreshOptions: PublicationRefreshOptions = {}): Patch | null => {
		const ops: PatchOp[] = [];
		if (refreshOptions.settle === true) {
			const settled = projection.settle(document);
			document = settled.document;
			if (settled.patch) ops.push(...settled.patch.ops);
		}
		const refreshed = projection.refreshFrom(document, (from) => source.readEntries(from));
		document = refreshed.document;
		if (refreshed.patch) ops.push(...refreshed.patch.ops);

		// Status fields the entry list cannot supply. `publishOp` installs the write
		// into the held root and queues the same operation, so the two halves cannot
		// disagree about a field's value.
		const publishOp = (op: PatchOp): void => {
			install([op]);
			ops.push(op);
		};
		const facts = source.status(refreshOptions.settle === true || refreshOptions.usage === true);
		if (facts.model !== undefined) {
			const current = document.status.model;
			if (current.provider !== facts.model.provider || current.modelId !== facts.model.modelId) {
				publishOp(statusOp("model", facts.model));
			}
		}
		if (facts.thinkingLevel !== undefined && document.status.thinkingLevel !== facts.thinkingLevel) {
			publishOp(statusOp("thinkingLevel", facts.thinkingLevel));
		}
		if (facts.contextUsage !== undefined) {
			// pi hands back a fresh object per sample, so equality is structural.
			// The readout only moves at adopt/settle boundaries, not per token.
			if (JSON.stringify(facts.contextUsage) !== JSON.stringify(document.status.contextUsage)) {
				publishOp(statusOp("contextUsage", facts.contextUsage));
			}
		}
		if (refreshOptions.settle === true) {
			const kind = recoverableKindOf(document);
			if ((document.status.recoverableTurn ?? null) !== kind) publishOp(statusOp("recoverableTurn", kind));
		}

		if (ops.length === 0) return null;
		const patch: Patch = { ops };
		if (refreshOptions.emit !== false) emitPatch(patch);
		return patch;
	};

	// Bootstrap: install pi's entry list and the status a first frame needs
	// before anything is attached. No listener or connection exists yet, so this
	// publication has nowhere to go; the first `addConnection` sends it.
	refresh({ usage: true, emit: false });
	{
		// ADR 16: a resumed session can carry a broken tail, and the first replace
		// a client receives already carries the kind, so the affordance is there
		// on first paint.
		const kind = recoverableKindOf(document);
		if ((document.status.recoverableTurn ?? null) !== kind) install([statusOp("recoverableTurn", kind)]);
	}

	return {
		get document() {
			return document;
		},

		foldEvent(event, collect) {
			const transition = projection.applyEvent(document, event);
			document = transition.document;
			const ops: PatchOp[] = [...(transition.patch?.ops ?? [])];
			collect?.((extra) => {
				install(extra);
				ops.push(...extra);
			});
			if (ops.length > 0) emitPatch({ ops });
		},

		install,

		publish(ops) {
			if (ops.length === 0) return;
			const list: PatchOp[] = [...ops];
			document = applyPatch(document, list);
			emitPatch({ ops: list });
		},

		refresh,

		onPatch(listener) {
			patchListeners.add(listener);
			return () => patchListeners.delete(listener);
		},

		onSettled(listener) {
			settledListeners.add(listener);
			return () => settledListeners.delete(listener);
		},

		notifySettled(settlement) {
			for (const listener of settledListeners) listener(settlement);
		},

		addConnection(handle, ref, cursor = null) {
			// Attach is a publication boundary. Refresh first and publish what it
			// discovers to the clients already attached: their mirrors must not
			// miss entries the refresh consumes, and the read position advances
			// with it, so a later refresh would never resend them.
			refresh({ usage: true });
			connectionHandles.add(handle);
			handle.onInitialSync(buildInitialSync(createProjectionView(document), ref, cursor));
		},

		removeConnection(handle) {
			connectionHandles.delete(handle);
		},
	};
}
