// ============================================================================
// useRpc — the React seam over the typed RPC verbs.
//
// Session verbs address the committed attachment through the Session component
// (`sessionCommands`), so a provisional cache paint or an in-flight transition
// has no target to write to. Directory, repository, credential, and listing
// verbs are connection-scoped RPCs and read the current client. Navigation is
// forwarded to the application's instance. Toasts on failure.
// ============================================================================

import { useCallback, useMemo } from "react";
import type {
	AsrCredential,
	DirectoryListing,
	Failure,
	GitDiffReply,
	GitDiffState,
	GitHistoryQuery,
	GitHistoryReply,
	GitRefsReply,
	GitResetPreviewReply,
	GitResetReply,
	ImageContent,
	ModelRef,
	PinnedModelSelection,
	RpcReplyOutcomeFor,
	SessionInfo,
	SessionLocation,
	SnapshotFile,
	SnapshotState,
} from "../../../../src/model/index.ts";
import { failureOf } from "../../../../src/model/index.ts";
import { projectPath, sessionPath } from "../lib/routes.ts";
import { rememberAddress } from "../persist/index.ts";
import { agentRowsKey, getStore, selectRenderDiverged } from "../state/index.ts";
import {
	getSessionClient,
	sessionCommands,
	sessionCreate,
	sessionLatest,
	sessionOpen,
	sessionShowLauncher,
	sessionShowProject,
} from "./sessionApp.ts";
import { projectPageFromReply, SESSION_PAGE_SIZE } from "./sessionList.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rpcErrorToast(err: unknown, fallback?: string): void {
	const message = err instanceof Error ? err.message : typeof err === "string" ? err : (fallback ?? "Unknown error");
	getStore().getState().pushToast(`rpc:${Date.now()}`, message);
}

/** What every verb's outcome carries: the outcome bit and the failure the host
 * stated. A verb that answers with data adds its own fields on top. */
type ReplyEnvelope = { id: string; ok: boolean; failure?: Failure };

/**
 * Run one RPC, toasting on failure and returning the reply so callers can
 * branch on success. `reply.ok === false` toasts and returns the reply;
 * a throw / missing client toasts and returns undefined.
 */
async function rpc<R extends ReplyEnvelope>(
	fn: () => Promise<R> | undefined,
	fallback: string,
): Promise<R | undefined> {
	try {
		const reply = await fn();
		if (reply && !reply.ok) rpcErrorToast(reply.failure?.message, fallback);
		return reply;
	} catch (err) {
		rpcErrorToast(err, fallback);
		return undefined;
	}
}

/** The verbs of the committed attachment, or null while the displayed target
 * is provisional. A command issued then would address the attachment the view
 * is leaving, so the caller is told to wait for the transition to settle. */
function committedCommands(): ReturnType<typeof sessionCommands> {
	const commands = sessionCommands();
	if (commands === null) rpcErrorToast(new Error("The session is still opening"), "not ready");
	return commands;
}

/** Record the address of every returned row so a later cold load can find the
 * cache cursor (core/sync.md is keyed by sessionId; architecture.md §2 addresses
 * by stem). */
function rememberRows(rows: SessionInfo[] | undefined): void {
	if (!rows) return;
	for (const row of rows) rememberAddress(row.projectId, row.stem, row.sessionId);
}

// ---------------------------------------------------------------------------
// useRpc
// ---------------------------------------------------------------------------

export function useRpc() {
	/** Send a message. The reply is an admission acknowledgement (ADR 12 Reply
	 * semantics), so it arrives as soon as preflight accepted the prompt — never
	 * at turn settle. A reply-less rejection means the outcome is *unknown*, not
	 * failed: the turn may already be running, so the sender must not restore its
	 * draft (see useComposerCommit) and the toast must not read as a rejection. */
	const prompt = useCallback(
		async (text: string, images?: ImageContent[], model?: ModelRef, thinkingLevel?: string) => {
			const commands = sessionCommands();
			if (!commands) {
				rpcErrorToast(new Error("Not connected"), "prompt failed");
				return undefined;
			}
			let reply: RpcReplyOutcomeFor<"prompt">;
			try {
				reply = await commands.prompt(text, images, model, thinkingLevel);
			} catch (err) {
				getStore()
					.getState()
					.pushToast(
						"rpc:prompt-unknown",
						`Lost the reply to your message (${err instanceof Error ? err.message : String(err)}) — check the session`,
					);
				return undefined;
			}
			if (!reply.ok) rpcErrorToast(reply.failure?.message, "prompt failed");
			return reply;
		},
		[],
	);

	const abort = useCallback(() => rpc(() => committedCommands()?.abort(), "abort failed"), []);

	const discardSteer = useCallback(() => rpc(() => committedCommands()?.discardSteer(), "discard steer failed"), []);

	/** Manual compaction. Unlike the generic wrapper this never toasts: the
	 * composer owns the outcome, and its rule is that a press is answered by the
	 * surface that made it. A failure is returned as an `ok: false` reply (pi's
	 * reason, or the transport's) for an in-place line. */
	const compact = useCallback(
		async (customInstructions?: string): Promise<RpcReplyOutcomeFor<"compact"> | undefined> => {
			const commands = sessionCommands();
			if (!commands) return undefined;
			try {
				return await commands.compact(customInstructions);
			} catch (err) {
				return { id: "", ok: false, failure: failureOf(err) };
			}
		},
		[],
	);

	const setPinnedModels = useCallback(
		(models: PinnedModelSelection[]) => rpc(() => getSessionClient()?.setPinnedModels(models), "pin model failed"),
		[],
	);

	const renameSession = useCallback(async (name: string) => {
		// The server broadcasts sessions_changed for the Project (architecture.md §2), so
		// no client-side refresh is needed.
		await rpc(() => committedCommands()?.renameSession(name), "rename session failed");
	}, []);

	const setLabel = useCallback(
		(entryId: string, label: string) => rpc(() => committedCommands()?.setLabel(entryId, label), "set label failed"),
		[],
	);

	const navigate = useCallback(
		(entryId: string | null) => rpc(() => committedCommands()?.navigate(entryId), "navigate failed"),
		[],
	);

	/** Recover the broken tail turn (ADR 16). The reply arrives after the
	 * recovered run settles (this verb is completion-style, unlike `prompt`); the
	 * client's in-flight treatment is the composer's own isBusy gate. */
	const recoverTurn = useCallback(() => rpc(() => committedCommands()?.recoverTurn(), "recover turn failed"), []);

	/** Resolve-or-activate a session by address and make it the current one.
	 * The transition — optimistic staging, the candidate switch, the rollback
	 * on failure — is the Session component's; this wrapper reports the
	 * outcome the way the rpc helper did. A superseded transition is a silent
	 * no-op (a newer intent owns the view — nothing failed), so it toasts
	 * nothing. */
	const openSession = useCallback(async (projectId: string, stem: string, sessionId?: string) => {
		const result = await sessionOpen({ projectId, stem }, { sessionId });
		if (result.kind === "failed") {
			rpcErrorToast(new Error(result.failure.message), "open session failed");
		}
	}, []);

	/** Open a Project's home (compose-only) without a session attached. The
	 * detach-then-commit transition is the Session component's. */
	const openProject = useCallback(async (projectId: string) => {
		const result = await sessionShowProject(projectId);
		if (result.kind === "failed") rpcErrorToast(new Error(result.failure.message), "detach failed");
	}, []);

	/** Create a session in a Project by sending its first prompt. The prompt
	 * (with optional attachments and a pre-session model choice) is admitted
	 * server-side before the attach (ADR 12 slice) — the initial sync the
	 * client navigates into carries the in-flight turn, and the transition
	 * (including the operation id that attributes its initial sync) is the
	 * Session component's. Returns true on success so the caller can clear
	 * (or keep) its draft. */
	const newSession = useCallback(
		async (
			projectId: string,
			text: string,
			options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
		) => {
			const result = await sessionCreate(projectId, text, options);
			if (result.kind === "failed") {
				rpcErrorToast(new Error(result.failure.message), "new session failed");
			}
			return result.kind === "settled";
		},
		[],
	);

	/** Open the alias address `/@latest` (ADR 13): the most recently active
	 * live Session, or the most recent durable Session across Projects (which
	 * the open activates), without leaving the alias URL. Any later explicit
	 * navigation rewrites the URL to the real address; a reload re-resolves
	 * the alias, possibly onto a newer session. */
	const openLatest = useCallback(async () => {
		const result = await sessionLatest();
		if (result.kind === "failed") rpcErrorToast(new Error(result.failure.message), "open latest failed");
	}, []);

	/** Back to the Launcher: unbind server-side (the commit is the Session
	 * component's, on a successful detach), then clear local state. */
	const detach = useCallback(async () => {
		const result = await sessionShowLauncher();
		if (result.kind === "failed") rpcErrorToast(new Error(result.failure.message), "detach failed");
	}, []);

	/** End a session's runtime, then move its file under the trash prefix
	 * (trashSession verb). Unconfirmed by design; the row leaves the queue and
	 * the history page, and the file is no longer discovered. When the trashed
	 * address is the one on screen, land on the Project home — the server-side
	 * binding is severed and the session is no longer addressable. */
	const trashSession = useCallback(
		async (projectId: string, stem: string) => {
			const reply = await rpc(() => getSessionClient()?.trashSession(projectId, stem), "trash session failed");
			if (!reply?.ok) return;
			const store = getStore();
			if (store.getState().currentProjectId === projectId && store.getState().currentStem === stem) {
				await openProject(projectId);
			}
		},
		[openProject],
	);

	/** Place a session: Inbox, Later, or Archive. The resulting queue arrives
	 * from the daemon — the push converges every tab. Moving to Archive also
	 * ends the runtime, so a Session on screen is re-attached: the reader moved
	 * it to history, not away from the page. */
	const setSessionLocation = useCallback(
		async (projectId: string, stem: string, location: SessionLocation) => {
			const sessionId = getStore()
				.getState()
				.queue.find((r) => r.projectId === projectId && r.stem === stem)?.sessionId;
			const reply = await rpc(
				() => getSessionClient()?.setSessionLocation(projectId, stem, location),
				"move session failed",
			);
			if (!reply?.ok) return;
			const store = getStore();
			if (location !== "archive" || store.getState().currentProjectId !== projectId) return;
			if (store.getState().currentStem !== stem) return;
			// The archive move disposed the runtime, so the binding this tab held is
			// severed (the daemon answers with `session_closed`, which lands on the
			// Project home). Re-open the address to keep reading it: an archived
			// Session is browsable history, and a fresh Activation resumes it.
			await openSession(projectId, stem, sessionId);
		},
		[openSession],
	);

	/** Fetch a sidebar folder's first session page (lazy, on expand), and refetch it
	 * when a queue delta marked it due. Also the retry path: an error page is
	 * re-fetched. A ready page keeps its rows while the refetch is in flight, so
	 * invalidation never blanks the rail; a missing client (offline expand) lands
	 * in the error state without a toast — the folder shows Retry and heals on
	 * reconnect. */
	const loadFolderSessions = useCallback(async (projectId: string) => {
		const store = getStore();
		const existing = store.getState().sessionPages[projectId];
		// A first load in flight owns the key, and a page that is current or already
		// being refreshed needs nothing.
		if (existing?.kind === "loading") return;
		if (existing?.kind === "ready" && existing.freshness !== "due") return;
		if (existing?.kind === "ready") store.getState().refreshSessionPage(projectId);
		else store.getState().beginSessionPage(projectId);
		const pending = store.getState().sessionPages[projectId];
		const reply = await rpc(
			() => getSessionClient()?.listSessions(projectId, SESSION_PAGE_SIZE),
			"load sessions failed",
		);
		// Superseded (a reconnect reset, or another invalidation marked it due again):
		// leave the newer state alone.
		if (store.getState().sessionPages[projectId] !== pending) return;
		const page = projectPageFromReply(reply);
		if (page) {
			store.getState().setSessionPage(projectId, page.sessions, page.hasMore, page.nextCursor);
		} else {
			store.getState().setSessionPageError(projectId);
		}
	}, []);

	/** Load the next page of a sidebar folder's history. Only a current page can
	 * paginate: a refetch starts again from the first page and resets the cursor,
	 * so a deeper append built on the previous ordering would corrupt it. */
	const loadMoreFolderSessions = useCallback(async (projectId: string) => {
		const page = getStore().getState().sessionPages[projectId];
		if (!page || page.kind !== "ready" || page.freshness !== "fresh") return;
		const reply = await rpc(
			() => getSessionClient()?.listSessions(projectId, SESSION_PAGE_SIZE, page.nextCursor),
			"load more sessions failed",
		);
		if (reply?.ok) {
			rememberRows(reply.sessions);
			getStore()
				.getState()
				.appendSessionPage(projectId, reply.sessions, reply.hasMore === true, reply.nextCursor ?? null);
		}
	}, []);

	/** Fetch one agent directory: the spawned children of `parentStem`, which
	 * history never lists (architecture.md §2). Whole and unpaged, so the reply
	 * installs as-is; the request is made for an absent entry or one a history
	 * notice marked due, so a failed one waits for the next notice rather than
	 * looping, and an invalidated one keeps drawing its rows until the reply
	 * lands. */
	const loadAgentRows = useCallback(async (projectId: string, parentStem: string) => {
		const store = getStore();
		const key = agentRowsKey(projectId, parentStem);
		const existing = store.getState().agentRows[key];
		if (existing?.kind === "loading") return;
		if (existing?.kind === "ready" && existing.freshness !== "due") return;
		if (existing?.kind === "ready") store.getState().refreshAgentRows(key);
		else store.getState().beginAgentRows(key);
		const pending = store.getState().agentRows[key];
		const reply = await rpc(
			() => getSessionClient()?.listSessions(projectId, undefined, null, parentStem),
			"load agent rows failed",
		);
		// Superseded (a reconnect reset, or another invalidation marked it due again):
		// leave the newer state alone.
		if (getStore().getState().agentRows[key] !== pending) return;
		const page = projectPageFromReply(reply);
		if (page) getStore().getState().setAgentRows(key, page.sessions);
		else getStore().getState().setAgentRowsError(key);
	}, []);

	return useMemo(
		() => ({
			prompt,
			abort,
			discardSteer,
			compact,
			setPinnedModels,
			renameSession,
			setLabel,
			navigate,
			recoverTurn,
			openSession,
			openProject,
			openLatest,
			newSession,
			detach,
			trashSession,
			setSessionLocation,
			loadFolderSessions,
			loadMoreFolderSessions,
			loadAgentRows,
		}),
		[
			prompt,
			abort,
			discardSteer,
			compact,
			setPinnedModels,
			renameSession,
			setLabel,
			navigate,
			recoverTurn,
			openSession,
			openProject,
			openLatest,
			newSession,
			detach,
			trashSession,
			setSessionLocation,
			loadFolderSessions,
			loadMoreFolderSessions,
			loadAgentRows,
		],
	);
}

/** Path completion (ADR 12): `prefix` resolves against the Project's cwd, so
 * the Project home completes pre-send without a session attached. */
export async function listFilesRpc(
	projectId: string,
	prefix: string,
): Promise<Array<{ path: string; isDirectory: boolean }>> {
	const client = getSessionClient();
	if (!client) return [];
	try {
		const reply = await client.listFiles(projectId, prefix);
		if (!reply.ok) return [];
		return reply.entries;
	} catch {
		return [];
	}
}

/**
 * Dictation credentials (`asrCredentials`). Prefetched by the composer, not
 * toasted: the composer disables its control and shows the reason in place, so
 * a daemon that cannot register a device or mint a token is a capability
 * answer rather than an error the user has to dismiss.
 */
export async function asrCredentialsRpc(): Promise<{ auth: AsrCredential } | { error: string }> {
	const client = getSessionClient();
	if (!client) return { error: "not connected" };
	try {
		const reply = await client.asrCredentials();
		if (!reply.ok) return { error: reply.failure?.message ?? "credentials unavailable" };
		return { auth: reply.auth };
	} catch (err) {
		return { error: err instanceof Error ? err.message : "credentials unavailable" };
	}
}

/**
 * Rewrite one draft (`textPolish`). Untoasted, like `asrCredentialsRpc`: the
 * composer states the answer in its dictation toolbar, and a press is the only
 * thing that can fail there. Cancellation is the caller's business — the client
 * has no request cancellation, so a caller that stops caring ignores the answer
 * while the daemon's own request finishes inside its timeout.
 */
export async function textPolishRpc(text: string): Promise<{ text: string } | { error: string }> {
	const client = getSessionClient();
	if (!client) return { error: "Text polish needs a daemon connection" };
	try {
		const reply = await client.textPolish(text);
		if (!reply.ok) {
			return { error: reply.failure?.message ?? "Text polish is unavailable" };
		}
		return { text: reply.text };
	} catch (err) {
		return { error: err instanceof Error ? err.message : "Text polish is unavailable" };
	}
}

/**
 * Branch-target selection matrix, shared by the conversation sibling pager
 * and the keyboard ring: when the session is idle and the rendering leaf
 * follows the live leaf, this is a real branch switch (navigate RPC); while
 * busy or peeking it degrades to a read-only rendering-leaf re-target —
 * browse never mutates. Callers pass the subtree's newest leaf
 * (`newestLeafInSubtree`); `setRenderLeaf` clamps uncommitted targets to
 * their nearest committed ancestor.
 */
export function useBranchSelect() {
	const { navigate } = useRpc();
	return useCallback(
		(targetLeaf: string | null) => {
			const s = getStore().getState();
			const busy = s.document.status.isStreaming || s.document.status.isCompacting;
			if (!busy && !selectRenderDiverged(s)) {
				void navigate(targetLeaf);
				return;
			}
			s.setRenderLeaf(targetLeaf);
		},
		[navigate],
	);
}

/** host/git-stamps.md: fetch `git show --stat` output for a recorded commit. Returns
 * null on any failure (no client, ok:false, throw) — the caller renders a
 * graceful "not available" state; no toast, the failure is expected for
 * rebased-away commits. */
export async function gitShowRpc(commit: string): Promise<{ output: string; truncated: boolean } | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.gitShow(commit);
		if (!reply.ok) return null;
		return { output: reply.output, truncated: reply.truncated };
	} catch {
		return null;
	}
}

/** Resolve the comparison base for reviewing one commit (see GitBaseRequest):
 * its first parent, or the repository's empty-tree oid for a root commit.
 * Returns null on any failure — the same graceful contract as gitShowRpc; an
 * unreachable commit is expected after a rebase and has nothing to show. */
export async function gitBaseRpc(directory: string, commit: string): Promise<string | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.gitBase(directory, commit);
		if (!reply.ok) return null;
		return reply.baseline === "" ? null : reply.baseline;
	} catch {
		return null;
	}
}

/** The browser's diff *directive* — the file list, statuses, and line counts
 * between two repository states under an absolute directory (see
 * GitDiffRequest). Content is fetched per file with `readFileRpc`. Returns
 * null on any failure — same graceful-failure contract as gitShowRpc. */
export async function gitDiffRpc(
	directory: string,
	oldState: GitDiffState,
	newState: GitDiffState,
): Promise<GitDiffReply | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.gitDiff(directory, oldState, newState);
		if (!reply.ok) return null;
		return reply;
	} catch {
		return null;
	}
}

/** One page of the commit log under an absolute directory (see
 * GitHistoryRequest). Returns null on any failure — the same graceful-failure
 * contract as gitDiffRpc; the pane says the read is unavailable. */
export async function gitHistoryRpc(directory: string, query: GitHistoryQuery = {}): Promise<GitHistoryReply | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.gitHistory(directory, query);
		if (!reply.ok) return null;
		return reply;
	} catch {
		return null;
	}
}

/** The branches, tags, and worktree checkouts of one repository (see
 * GitRefsRequest). Returns null on any failure. */
export async function gitRefsRpc(directory: string): Promise<GitRefsReply | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.gitRefs(directory);
		if (!reply.ok) return null;
		return reply;
	} catch {
		return null;
	}
}

/** What resetting one worktree to `target` would drop (see
 * GitResetPreviewRequest). Returns null on any failure; the dialog then states
 * that the brief is unavailable instead of drawing a reset it cannot describe. */
export async function gitResetPreviewRpc(directory: string, target: string): Promise<GitResetPreviewReply | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.gitResetPreview(directory, target);
		if (!reply.ok) return null;
		return reply;
	} catch {
		return null;
	}
}

/** Reset a worktree to `target` (see GitResetRequest). Returns null on any
 * failure, including the host refusing a worktree that moved since the preview;
 * the dialog reports it and keeps itself open. */
export async function gitResetRpc(
	directory: string,
	target: string,
	options: { clean: boolean; expectedHead: string },
): Promise<GitResetReply | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.gitReset(directory, target, options);
		if (!reply.ok) return null;
		return reply;
	} catch {
		return null;
	}
}

/** Read one absolute path at one repository state (see ReadFileRequest).
 * Serves the browser's file pane and its review sections alike — an omitted
 * or `"worktree"` state is the live file, a pinned oid / `"head"` is a
 * commit's blob, `"index"` is the staged blob. Returns null on transport
 * failure; `absent` and `binary` come back as values, not failures. */
export async function readFileRpc(path: string, state?: SnapshotState): Promise<SnapshotFile | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.readFile(path, state);
		if (!reply.ok) return null;
		return reply;
	} catch {
		return null;
	}
}

/** Read a bounded image at one repository state as a data URL for Markdown
 * prose. Returns null when transport fails, the file is not a bounded image,
 * or the host returned no base64 payload. */
export async function readImageRpc(
	path: string,
	state?: SnapshotState,
): Promise<{ mimeType: string; dataUrl: string } | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.readFile(path, state, "base64");
		if (!reply.ok || reply.kind !== "binary" || reply.content === undefined || reply.mimeType === undefined)
			return null;
		return { mimeType: reply.mimeType, dataUrl: `data:${reply.mimeType};base64,${reply.content}` };
	} catch {
		return null;
	}
}

/** List one absolute directory's immediate children at one repository state
 * (see ListDirectoryRequest). Returns null on transport failure; a missing
 * directory comes back as an `absent` listing, not a failure. */
export async function listDirectoryRpc(path: string, state?: SnapshotState): Promise<DirectoryListing | null> {
	const client = getSessionClient();
	if (!client) return null;
	try {
		const reply = await client.listDirectory(path, state);
		if (!reply.ok) return null;
		return reply;
	} catch {
		return null;
	}
}

/** The Project home URL (architecture.md §2), for callers that need it without the hook. */
export { projectPath, sessionPath };
