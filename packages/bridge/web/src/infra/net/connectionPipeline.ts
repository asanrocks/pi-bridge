// ============================================================================
// connectionPipeline — per-connection registry push ingestion. One pipeline is
// created per WebSocket and handles the daemon's registry broadcasts:
// `sessions_changed`, `active_sessions_changed`, `pinned_models_changed`.
//
// Conversation frames (`replace`/`patch`/`persistence`/`payload`) do not pass
// through here: the persistence client consumes them (ADR 17), and the
// conversation controller is the only writer of conversation state into the
// store. The legacy mirror still applies them internally (BridgeClient), but
// it is not a conversation owner on the reading path.
//
// After cleanup() the pipeline is frozen: a dead or superseded connection
// never writes into the store.
// ============================================================================

import type { BridgeClient, ServerPushMessage } from "../../../../src/core/index.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import { getStore } from "../state/store.tsx";

export interface ConnectionPipeline {
	/** Push handler for BridgeClient.onPush. No-op after cleanup. */
	onPush(push: ServerPushMessage): void;
	/** Freeze writes. */
	cleanup(): void;
}

export function createConnectionPipeline(client: BridgeClient): ConnectionPipeline {
	void client;
	let disposed = false;

	const onPush = (push: ServerPushMessage) => {
		if (disposed) return;
		const store = getStore();

		// Project-scoped session-list refresh (ADR 11). The sidebar folder
		// cache is the only consumer: refresh a page that is already cached;
		// never load one just because the push arrived (folders fetch on
		// expand). Loading pages heal via their in-flight fetch.
		if (push.kind === "sessions_changed") {
			for (const row of push.sessions) rememberAddress(row.projectId, row.stem, row.sessionId);
			if (store.getState().sessionPages[push.projectId]?.kind === "ready") {
				store
					.getState()
					.setSessionPage(push.projectId, push.sessions, push.hasMore === true, push.nextCursor ?? null);
			}
			return;
		}

		// Global active/streaming snapshot.
		if (push.kind === "active_sessions_changed") {
			for (const row of push.sessions) rememberAddress(row.projectId, row.stem, row.sessionId);
			store.getState().setActiveSessions(push.sessions);
			return;
		}

		// Daemon-global pinned list (ADR 15): one concept, replaced wholesale.
		if (push.kind === "pinned_models_changed") {
			store.getState().setPinnedModels(push.pinnedModels);
			return;
		}

		// Conversation frames are the persistence client's; nothing to do.
	};

	return {
		onPush,
		cleanup() {
			disposed = true;
		},
	};
}
