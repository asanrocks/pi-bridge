// ============================================================================
// sessionList — decode a Project's `listSessions` page (architecture.md §2).
//
// The sidebar renders the `SessionInfo` rows, so the decode lives in exactly
// one place: page cursor, `hasMore`, and the address→id index (the client cache, core/sync.md
// cursors are keyed by `sessionId`, while the URL only carries
// `(projectId, stem)`).
// ============================================================================

import type {
	ListSessionsReply,
	RpcFailureReply,
	SessionInfo,
	SessionListCursor,
} from "../../../../src/model/index.ts";
import { rememberAddress } from "../persist/index.ts";

/** First page size for a Project's history. */
export const SESSION_PAGE_SIZE = 10;

export interface ProjectPage {
	sessions: SessionInfo[];
	hasMore: boolean;
	nextCursor: SessionListCursor | null;
}

/**
 * Decode a `listSessions` reply and record every row's address→sessionId.
 * Returns null for a failed reply so the caller leaves the existing list
 * untouched; an ok reply with zero rows is a real (empty) page and clears it.
 */
export function projectPageFromReply(reply: ListSessionsReply | RpcFailureReply | undefined): ProjectPage | null {
	if (!reply?.ok) return null;
	const sessions = reply.sessions;
	for (const row of sessions) rememberAddress(row.projectId, row.stem, row.sessionId);
	return {
		sessions,
		hasMore: reply.hasMore === true,
		nextCursor: reply.nextCursor ?? null,
	};
}
