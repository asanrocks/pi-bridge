// ============================================================================
// Replica publication — the live-content buffer and the schedule that writes it.
//
// A streamed turn is a run of live operations; publishing each one would put a
// store write on the token cadence. The buffer holds content the replica has
// already applied, and a flush publishes the replica's CURRENT document and
// revision, so coalescing can never publish an older root.
//
// The buffer belongs to one socket. A reconnect replaces the wire, and the
// successor's replica is not this buffer's to publish, so a flush compares the
// buffering owner with the current wire and drops the batch when they differ —
// the same rule a teardown applies when it names its socket. This decides
// nothing about selection: an initial sync drops the buffer before it commits
// the attachment, and the reactor never sees these operations.
//
// The schedule is injected so a test drives it deterministically: one store
// write per animation frame while visible, a coarse timer while hidden
// (backgrounded tabs suspend frames), and an urgent synchronous flush for a
// status operation, whose deferred write in a hidden tab would lose the
// streaming→idle transition a completion notification reads.
// ============================================================================

import type { Document, PatchOp } from "../../../../src/core/document/contract.ts";
import { isStatusPath } from "../../../../src/core/document/index.ts";
import type { SessionDeps, SessionWire } from "./contract.ts";

/** The hidden-tab publication interval: backgrounded tabs suspend animation
 * frames, so a scheduled frame flush would never run while hidden. */
const HIDDEN_FLUSH_MS = 1_000;

export interface ReplicaPublicationOptions {
	readonly deps: SessionDeps;
	/** A closed instance publishes nothing: the store, the route, and the
	 * address index belong to the successor or to a page that is going away. */
	isClosed(): boolean;
	/** The consequence a published replica implies (the cache write-through).
	 * Publication owns no opinion about persistence. */
	onPublished(document: Document): void;
}

export interface ReplicaPublication {
	/** Buffer live content from the socket `wire` names; a status operation
	 * flushes now. */
	ingest(wire: SessionWire, ops: PatchOp[]): void;
	/** Drop the buffer, when it belongs to `wire` if one is named. */
	interrupt(wire?: SessionWire): void;
	/** Drop the buffer, the schedule, and the visibility listener. */
	close(): void;
}

export function createReplicaPublication(options: ReplicaPublicationOptions): ReplicaPublication {
	const { deps, isClosed, onPublished } = options;
	let pendingOps: PatchOp[] | null = null;
	/** The socket the buffered operations came from. The buffer belongs to one
	 * Connection: a flush after a reconnect must not publish the successor's
	 * replica as if the old attachment's ops produced it. */
	let pendingOwner: SessionWire | null = null;
	let frameCancel: (() => void) | null = null;
	let hideTimer: ReturnType<typeof setTimeout> | null = null;

	const cancelScheduled = (): void => {
		if (frameCancel !== null) {
			frameCancel();
			frameCancel = null;
		}
		if (hideTimer !== null) {
			clearTimeout(hideTimer);
			hideTimer = null;
		}
	};

	/** Write the replica's document and revision as one publication, then the
	 * consequence it implies. A closed instance publishes neither. */
	const publishReplica = (): void => {
		if (isClosed()) return;
		const mirror = deps.wire()?.mirror;
		if (mirror === undefined) return;
		const doc = mirror.document;
		deps.port.publish({ kind: "replica", document: doc, revision: mirror.revision });
		onPublished(doc);
	};

	const flush = (): void => {
		const owner = pendingOwner;
		cancelScheduled();
		pendingOps = null;
		pendingOwner = null;
		// The socket that buffered the ops ended or was replaced: the successor's
		// replica is not this buffer's to publish.
		if (owner !== null && owner !== deps.wire()) return;
		publishReplica();
	};

	const scheduleFlush = (): void => {
		ensureVisibilityListener();
		if (deps.scheduler.hidden()) {
			if (hideTimer === null) hideTimer = setTimeout(flush, HIDDEN_FLUSH_MS);
		} else if (frameCancel === null) {
			frameCancel = deps.scheduler.scheduleFrame(flush);
		}
	};

	/** Registered on the first live publication, not at construction: a boot
	 * with no streaming Session never touches the browser's visibility API, and
	 * a Node test can construct the production wiring without a DOM. */
	let offVisibilityChange: (() => void) | null = null;
	const ensureVisibilityListener = (): void => {
		if (offVisibilityChange !== null) return;
		offVisibilityChange = deps.scheduler.onVisibilityChange(() => {
			if (deps.scheduler.hidden()) {
				if (frameCancel !== null) {
					frameCancel();
					frameCancel = null;
				}
				if (pendingOps !== null && hideTimer === null) hideTimer = setTimeout(flush, HIDDEN_FLUSH_MS);
			} else {
				if (hideTimer !== null) {
					clearTimeout(hideTimer);
					hideTimer = null;
				}
				if (pendingOps !== null) flush();
			}
		});
	};

	/** The initial-sync barrier and socket teardown: the buffered ops describe
	 * the attachment that just ended, so they are dropped, never published. A
	 * teardown names its socket; it must not clear a successor's buffer. */
	const interrupt = (wire?: SessionWire): void => {
		if (wire !== undefined && pendingOwner !== null && pendingOwner !== wire) return;
		cancelScheduled();
		pendingOps = null;
		pendingOwner = null;
	};

	return {
		ingest(wire, ops) {
			if (pendingOwner !== wire) {
				// A new socket starts a new buffer; the previous one belonged to an
				// attachment that ended.
				interrupt();
				pendingOwner = wire;
				pendingOps = [];
			}
			for (const op of ops) pendingOps?.push(op);
			if (ops.some((op) => isStatusPath(op.path))) flush();
			else scheduleFlush();
		},

		interrupt,

		close() {
			offVisibilityChange?.();
			offVisibilityChange = null;
			interrupt();
		},
	};
}
