// ============================================================================
// connectionPipeline — one connection's transport adapter.
//
// The socket delivers typed pushes; this module routes them by owner. Session
// content (initial sync, live patches, a terminal close) and routing removal
// go to the Session component (`web/src/infra/session/`), which applies the
// replica, decides the view, coalesces live operations, publishes the document
// with its revision, and plans the cache writes that publication implies. The
// pipeline decides nothing about Session content and holds no document state.
//
// Listing and daemon frames are not Session content and are applied here: the
// queue (snapshot then deltas, with a lost delta replacing the socket), the
// settle occurrence log, the daemon aggregate, and the withdrawal notice. Those
// are store writes whose only ordering rule is the frame's own revision.
//
// After cleanup() the pipeline is frozen: a dead or superseded connection
// never writes into the store, and it drops the Session component's buffered
// publication so the successor's connection owns it.
// ============================================================================

import type { BridgeClient, ServerPushMessage } from "../../../../src/model/index.ts";
import { rememberAddress } from "../persist/index.ts";
import type { SessionObservation } from "../session/index.ts";
import { getStore } from "../state/index.ts";

/** What the pipeline may ask of its owner when its own state is no longer
 * trustworthy (a queue revision gap). Repair belongs to the Connection,
 * because only it owns the socket. */
export interface PipelineOwner {
	onResyncNeeded(reason: string): void;
}

/** The Session component seam this pipeline forwards content to. Injected by
 * the owner (the connection lifecycle), so the pipeline holds no global
 * reference to the component instance. */
export interface SessionSink {
	observe(event: SessionObservation): void;
	interruptPublication(ended: BridgeClient): void;
}

export interface ConnectionPipeline {
	/** Push handler for BridgeClient.onPush. No-op after cleanup. */
	onPush(push: ServerPushMessage): void;
	/** Tear down the connection's delivery: freeze writes and drop the Session
	 * component's pending publication for this socket. */
	cleanup(): void;
}

export function createConnectionPipeline(
	client: BridgeClient,
	sink: SessionSink,
	owner?: PipelineOwner,
): ConnectionPipeline {
	let disposed = false;

	const onPush = (push: ServerPushMessage) => {
		if (disposed) return;
		const store = getStore();

		// The global queue (host/runtime.md §Queue publication): a snapshot establishes the baseline, a delta
		// must be exactly one revision ahead of what this client holds. A gap
		// means frames were lost, so the connection is replaced rather than a
		// delta applied to a base it cannot trust.
		if (push.kind === "queue_changed") {
			if (push.mode === "snapshot") {
				for (const row of push.sessions) rememberAddress(row.projectId, row.stem, row.sessionId);
				store.getState().applyQueueSnapshot(push.sessions, push.revision);
				return;
			}
			if (push.revision !== store.getState().queueRevision + 1) {
				owner?.onResyncNeeded(`queue revision gap: ${store.getState().queueRevision} → ${push.revision}`);
				return;
			}
			for (const row of push.upsert) rememberAddress(row.projectId, row.stem, row.sessionId);
			store.getState().applyQueueDelta(push.upsert, push.remove, push.invalidateHistory, push.revision);
			return;
		}

		// One execution settled (host/runtime.md §Queue publication): an occurrence, so it is never inferred
		// from a queue revision, and its outcome is filed as reported. Which
		// outcomes this page treats as news is the notification hook's policy.
		if (push.kind === "session_settled") {
			store.getState().noteSettlement({
				session: push.session,
				outcome: push.outcome,
				...(push.name !== undefined ? { name: push.name } : {}),
			});
			return;
		}

		// The daemon aggregate (registrations, the pinned scope, ADR 15): one
		// absolute frame. The store drops one older than what this page holds, and
		// a Project that left it is no longer routed — its home and its Sessions
		// have nowhere to be, so the Session component lands on the launcher.
		if (push.kind === "daemon_info_changed") {
			const before = store.getState();
			store.getState().applyDaemonInfo(push);
			// A frame that lost by revision changed nothing: its Project list is older
			// than the one this page holds, so it decides no navigation either.
			if (store.getState().daemonInfoRevision === before.daemonInfoRevision) return;
			const live = new Set(push.projects.map((project) => project.id));
			const removed = before.projects.filter((project) => !live.has(project.id)).map((project) => project.id);
			if (removed.length > 0) sink.observe({ kind: "projects_removed", projectIds: removed });
			return;
		}

		// A Worker registration withdrew. The Daemon sends this before the frames
		// that describe the loss, so the store already knows why when the closes
		// arrive: the Launcher names the Project, and the Session component lands
		// on the launcher rather than a Project home that the next aggregate
		// removes.
		if (push.kind === "worker_unavailable") {
			store.getState().noteWorkerUnavailable(push.projectIds, push.failure);
			const names = push.projectIds.map((projectId) => `"${projectId}"`).join(", ");
			const subject = push.projectIds.length === 1 ? `Project ${names} is` : `Projects ${names} are`;
			// One toast per set of Projects: an upsert, so a registration that flaps
			// updates the reason instead of stacking notices.
			store
				.getState()
				.pushToast(
					`worker-unavailable:${push.projectIds.join(",")}`,
					`${subject} unavailable: ${push.failure.message}`,
				);
			return;
		}

		// Terminal ownership (host): the live runtime behind an address ended (a
		// Session was moved to Archive or Trash) and the server has already
		// severed this connection's attachment, so the document on screen can
		// never progress again.
		if (push.kind === "session_closed") {
			sink.observe({
				kind: "session_closed",
				generation: push.generation,
				projectId: push.projectId,
				stem: push.stem,
			});
			return;
		}

		// Address-bearing initial sync (replace, or a cursor-aware delta): the
		// Session component applies the replica, commits the attachment as one
		// publication, and owns the resulting cache repair/write-through.
		if (push.kind === "replace") {
			sink.observe({
				kind: "initial_sync",
				generation: push.generation,
				ref: push.session,
				ops: null,
				operationId: push.operationId,
			});
			return;
		}
		if (push.kind === "patch" && push.session) {
			sink.observe({
				kind: "initial_sync",
				generation: push.generation,
				ref: push.session,
				ops: push.ops,
				operationId: push.operationId,
			});
			return;
		}

		// Live content on the committed attachment: the component buffers it and
		// publishes the replica on its schedule. The client already dropped a
		// frame from another attachment (architecture.md §7).
		if (push.kind === "patch") {
			sink.observe({ kind: "live_patch", generation: push.generation, ops: push.ops });
		}
	};

	return {
		onPush,
		cleanup() {
			disposed = true;
			sink.interruptPublication(client);
		},
	};
}
