// ============================================================================
// useRpc — typed verb wrappers around the active endpoint's BridgeClient.
// Available immediately through the connection registry, no null-on-first-
// render issue. Toasts on failure.
// ============================================================================

import { useCallback, useMemo } from "react";
import type {
	BridgeClient,
	DirectoryListing,
	GitBaseReply,
	GitDiffReply,
	GitDiffState,
	GitShowReply,
	ImageContent,
	ListActiveSessionsReply,
	ListDirectoryReply,
	ListFilesReply,
	ModelRef,
	OperationTarget,
	ReadFileReply,
	RpcReply,
	SessionInfo,
	SnapshotFile,
	SnapshotState,
} from "../../../../src/core/index.ts";
import { projectPath, sessionPath } from "../lib/routes.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import { getStore } from "../state/store.tsx";
import { selectRenderDiverged } from "../state/ui.ts";
import { activeEndpointId } from "./activeEndpoint.ts";
import { activeClient } from "./connectionRegistry.ts";
import * as navigation from "./navigation.ts";
import { beginRequest, finishRequest, isRequestCurrent, requestKey } from "./requests.ts";
import { openAliasAddress, prepareSeed } from "./sessionBoot.ts";
import { loadFolderPage, loadMoreFolderPage } from "./sessionPages.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rpcErrorToast(err: unknown, fallback?: string): void {
	const message = err instanceof Error ? err.message : typeof err === "string" ? err : (fallback ?? "Unknown error");
	getStore().getState().pushToast(`rpc:${Date.now()}`, message);
}

/**
 * Run one RPC, toasting on failure and returning the reply so callers can
 * branch on success. `reply.ok === false` toasts and returns the reply;
 * a throw / missing client toasts and returns undefined.
 */
async function rpc(fn: () => Promise<RpcReply> | undefined, fallback: string): Promise<RpcReply | undefined> {
	try {
		const reply = await fn();
		if (reply && !reply.ok) rpcErrorToast(reply.error, fallback);
		return reply;
	} catch (err) {
		rpcErrorToast(err, fallback);
		return undefined;
	}
}

/**
 * Run one navigation transition. A superseded transition's failure describes
 * work the user already left, so it is neither reported nor allowed to steer
 * the caller: only a transition that still owns navigation can fail visibly
 * (ADR 18).
 */
async function transitionRpc(
	run: () => Promise<navigation.TransitionResult>,
	fallback: string,
): Promise<navigation.TransitionResult | undefined> {
	try {
		const result = await run();
		if (result.outcome === "failed") rpcErrorToast(result.error, fallback);
		return result;
	} catch (err) {
		rpcErrorToast(err, fallback);
		return undefined;
	}
}

/** Record the address of every returned row so a later cold load can find the
 * cache cursor (ADR 09 keyed by sessionId, ADR 11 addressed by stem). The
 * endpoint is the caller's captured one: these rows were answered by that
 * daemon, and a navigation during the request must not re-file them (ADR 18). */
function rememberRows(endpointId: string, rows: SessionInfo[] | undefined): void {
	if (!rows) return;
	for (const row of rows) rememberAddress(endpointId, row.projectId, row.stem, row.sessionId);
}

/** Run one Session command against the committed selection's explicit target.
 * The target is captured here, at the start of the user action, so the command
 * cannot be retargeted by a later navigation (ADR 18). */
function withTarget<T>(run: (client: BridgeClient, target: OperationTarget) => Promise<T>): Promise<T> {
	const { client, target } = navigation.currentTarget();
	return run(client, target);
}

// ---------------------------------------------------------------------------
// useRpc
// ---------------------------------------------------------------------------

/** The semantic result of creating a Session. A caller must not treat a
 * superseded creation as a failure of the view that replaced it. */
export type CreateSessionOutcome = "committed" | "failed" | "superseded" | "unavailable";

export function useRpc() {
	const prompt = useCallback(
		(text: string, images?: ImageContent[]) =>
			rpc(() => withTarget((client, target) => client.prompt(target, text, images)), "prompt failed"),
		[],
	);

	const abort = useCallback(() => rpc(() => withTarget((client, target) => client.abort(target)), "abort failed"), []);

	const discardSteer = useCallback(
		() => rpc(() => withTarget((client, target) => client.discardSteer(target)), "discard steer failed"),
		[],
	);

	const setModel = useCallback(
		(provider: string, model: string) =>
			rpc(() => withTarget((client, target) => client.setModel(target, provider, model)), "set model failed"),
		[],
	);

	const setThinkingLevel = useCallback(
		(level: string) =>
			rpc(() => withTarget((client, target) => client.setThinkingLevel(target, level)), "set thinking level failed"),
		[],
	);

	const setModelPinned = useCallback((provider: string, modelId: string, pinned: boolean) => {
		// A pin mutates the `enabledModels` scope of the Worker serving the
		// Project on screen (ADR 18). The Project home is the only surface that
		// offers it, so no Project means nothing to pin.
		const projectId = getStore().getState().currentProjectId;
		if (!projectId) return Promise.resolve(undefined);
		return rpc(() => activeClient()?.setModelPinned(provider, modelId, pinned, projectId), "pin model failed");
	}, []);

	const renameSession = useCallback(async (name: string) => {
		// The server broadcasts sessions_changed for the Project (ADR 11), so
		// no client-side refresh is needed.
		await rpc(() => withTarget((client, target) => client.renameSession(target, name)), "rename session failed");
	}, []);

	const setLabel = useCallback(
		(entryId: string, label: string) =>
			rpc(() => withTarget((client, target) => client.setLabel(target, entryId, label)), "set label failed"),
		[],
	);

	const navigate = useCallback(
		(entryId: string | null) =>
			rpc(() => withTarget((client, target) => client.navigate(target, entryId)), "navigate failed"),
		[],
	);

	/** Recover the broken tail turn (ADR 16). The run's first event flips
	 * streaming state, so — like a prompt — the reply arrives after the turn;
	 * the client's in-flight treatment is the composer's own isBusy gate. */
	const recoverTurn = useCallback(
		() => rpc(() => withTarget((client, target) => client.recoverTurn(target)), "recover turn failed"),
		[],
	);

	/** Resolve-or-activate a session by address and follow it. The navigation
	 * controller commits only when the target's initial sync establishes
	 * authority; a failed open leaves the current view exactly as it was. The
	 * cache read is passed in as the transition's preparation, so a newer view
	 * change supersedes it instead of being overridden when the read finishes
	 * (ADR 18). */
	const openSession = useCallback(async (projectId: string, stem: string, sessionId?: string) => {
		const client = activeClient();
		if (!client) return;
		const endpointId = activeEndpointId();
		// The controller leaves the alias view and stages the address (ADR 13/18).
		await transitionRpc(
			() =>
				navigation.openSession(endpointId, client, projectId, stem, {
					...(sessionId
						? {
								prepare: () => prepareSeed(endpointId, projectId, sessionId),
							}
						: {}),
				}),
			"open session failed",
		);
	}, []);

	/** Open a Project's home (compose-only) without a session attached. The
	 * navigation controller publishes the selection, address, and route (ADR 18). */
	const openProject = useCallback(async (projectId: string) => {
		const client = activeClient();
		if (!client) return;
		navigation.showProject(activeEndpointId(), client, projectId);
	}, []);

	/** Create a session in a Project by sending its first prompt. Creation is a
	 * command (ADR 18): the controller then observes the allocated address, and
	 * the pipeline commits it when its initial sync arrives. The outcome is
	 * returned to the caller so a superseded send is not treated as a failure. */
	const newSession = useCallback(
		async (
			projectId: string,
			text: string,
			options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
		): Promise<CreateSessionOutcome> => {
			const client = activeClient();
			if (!client) return "unavailable";
			const result = await transitionRpc(
				() => navigation.createSession(activeEndpointId(), client, projectId, text, options),
				"new session failed",
			);
			return result?.outcome ?? "unavailable";
		},
		[],
	);

	/** Open the alias address `/@latest` (ADR 13): the most recently active
	 * live Session, or the most recent durable Session across Projects (which
	 * the open activates), without leaving the alias URL. Any later explicit
	 * navigation rewrites the URL to the real address; a reload re-resolves
	 * the alias, possibly onto a newer session. */
	const openLatest = useCallback(async () => {
		const endpointId = activeEndpointId();
		const client = activeClient();
		if (!client) return;
		// Alias discovery runs inside the navigation transition: a newer view
		// choice supersedes it before anything is acquired or published, so a
		// resolution that lands after a switch cannot navigate the new endpoint.
		const result = await transitionRpc(() => openAliasAddress(endpointId, client, "latest"), "open latest failed");
		if (result?.outcome === "failed") navigation.showLauncher();
	}, []);

	/** Back to the Launcher. Releasing the observation is fire-and-forget: the
	 * Worker owns its lifetime, and a dropped link already freed it. */
	const detach = useCallback(async () => {
		navigation.showLauncher();
	}, []);

	/** Terminate a session's live instance (closeSession verb). Destructive
	 * and unconfirmed by design — the daemon disposes the activation now
	 * (aborting + flushing any in-flight turn); the history file survives, so
	 * the row simply drops from the active snapshot. */
	const closeSession = useCallback(async (projectId: string, stem: string) => {
		// The endpoint and client are captured with the command: the reply is
		// about that daemon's Session, and the follow-up navigation may only act
		// while the tab still shows the observation this command was composed on
		// (ADR 18, ADR 18).
		const endpointId = activeEndpointId();
		const client = activeClient();
		if (!client) return;
		const observation = navigation.shownObservation(endpointId, client);
		const authorization = navigation.authorizationFor(client, projectId, stem) ?? undefined;
		const reply = await rpc(() => client.closeSession(projectId, stem, authorization), "close session failed");
		if (!reply?.ok) return;
		// The viewed Session died: land on its Project home. A tab that has since
		// navigated elsewhere — including a fresh observation of the same address —
		// is left alone.
		navigation.leaveClosedSession(endpointId, client, projectId, stem, observation);
	}, []);

	/** Close a session, then move its file under the archive prefix
	 * (archiveSession verb). The close is unconditional and unconfirmed; the
	 * row leaves the active snapshot and the history page, and the file is no
	 * longer discovered. When the archived address is the one on screen, land
	 * on the Project home like closeSession does — the server-side binding is
	 * severed either way. */
	const archiveSession = useCallback(async (projectId: string, stem: string) => {
		const endpointId = activeEndpointId();
		const client = activeClient();
		if (!client) return;
		const observation = navigation.shownObservation(endpointId, client);
		const authorization = navigation.authorizationFor(client, projectId, stem) ?? undefined;
		const reply = await rpc(() => client.archiveSession(projectId, stem, authorization), "archive session failed");
		if (!reply?.ok) return;
		navigation.leaveClosedSession(endpointId, client, projectId, stem, observation);
	}, []);

	/** Refresh the global active/streaming snapshot without side effects. */
	const refreshActiveSessions = useCallback(async () => {
		// The endpoint is captured with the client: the reply describes the daemon
		// that answered, even if the tab moved on meanwhile (ADR 18).
		const endpointId = activeEndpointId();
		const token = beginRequest(requestKey(endpointId, "active"));
		try {
			const reply = await activeClient()?.listActiveSessions();
			if (!reply?.ok || !isRequestCurrent(token)) return;
			const data = reply as unknown as ListActiveSessionsReply;
			rememberRows(endpointId, data.sessions);
			getStore()
				.getState()
				.setActiveSessions(endpointId, data.sessions ?? []);
		} finally {
			finishRequest(token);
		}
	}, []);

	/** Fetch a sidebar folder's first session page (lazy, on expand). Also the
	 * retry path: an existing error page is re-fetched, a ready/loading one is
	 * left alone. A missing client (offline expand) lands in the error state
	 * without a toast — the folder shows Retry and heals on reconnect. */
	const loadFolderSessions = useCallback(async (projectId: string) => {
		const endpointId = activeEndpointId();
		const client = activeClient();
		if (!client) return;
		const result = await loadFolderPage(endpointId, client, projectId);
		if (result.outcome === "failed") rpcErrorToast(result.error, "load sessions failed");
	}, []);

	const loadMoreFolderSessions = useCallback(async (projectId: string) => {
		const endpointId = activeEndpointId();
		const client = activeClient();
		if (!client) return;
		const result = await loadMoreFolderPage(endpointId, client, projectId);
		if (result.outcome === "failed") rpcErrorToast(result.error, "load more sessions failed");
	}, []);

	return useMemo(
		() => ({
			prompt,
			abort,
			discardSteer,
			setModel,
			setModelPinned,
			setThinkingLevel,
			renameSession,
			setLabel,
			navigate,
			recoverTurn,
			openSession,
			openProject,
			openLatest,
			newSession,
			detach,
			closeSession,
			archiveSession,
			refreshActiveSessions,
			loadFolderSessions,
			loadMoreFolderSessions,
		}),
		[
			prompt,
			abort,
			discardSteer,
			setModel,
			setModelPinned,
			setThinkingLevel,
			renameSession,
			setLabel,
			navigate,
			recoverTurn,
			openSession,
			openProject,
			openLatest,
			newSession,
			detach,
			closeSession,
			archiveSession,
			refreshActiveSessions,
			loadFolderSessions,
			loadMoreFolderSessions,
		],
	);
}

/** Path completion (ADR 12): `prefix` resolves against the Project's cwd, so
 * the Project home completes pre-send without a session attached. */
export async function listFilesRpc(
	projectId: string,
	prefix: string,
): Promise<Array<{ path: string; isDirectory: boolean }>> {
	const client = activeClient();
	if (!client) return [];
	try {
		const reply = await client.listFiles(projectId, prefix);
		if (!reply.ok) return [];
		const r = reply as unknown as ListFilesReply;
		return (r.entries as Array<{ path: string; isDirectory: boolean }>) ?? [];
	} catch {
		return [];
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

/** ADR 10 v2: fetch `git show --stat` output for a recorded commit. Returns
 * null on any failure (no client, ok:false, throw) — the caller renders a
 * graceful "not available" state; no toast, the failure is expected for
 * rebased-away commits. */
export async function gitShowRpc(commit: string): Promise<{ output: string; truncated: boolean } | null> {
	const client = activeClient();
	if (!client) return null;
	try {
		const reply = await client.gitShow(navigation.currentTarget().target, commit);
		if (!reply.ok) return null;
		const r = reply as unknown as GitShowReply;
		return { output: r.output, truncated: r.truncated };
	} catch {
		return null;
	}
}

/** Run one Project-addressed query and decode its reply. A missing client,
 * missing Project, failed reply, or transport error is the same graceful null:
 * the browser is optional chrome over a live Session, never a blocker. */
async function projectRpc<T>(
	run: (client: BridgeClient, projectId: string) => Promise<RpcReply>,
	decode: (reply: RpcReply) => T | null,
): Promise<T | null> {
	const client = activeClient();
	const projectId = repoProjectId();
	if (!client || projectId === null) return null;
	try {
		const reply = await run(client, projectId);
		return reply.ok ? decode(reply) : null;
	} catch {
		return null;
	}
}

/** Resolve the comparison base for reviewing one commit (see GitBaseRequest):
 * its first parent, or the repository's empty-tree oid for a root commit.
 * Returns null on any failure — the same graceful contract as gitShowRpc; an
 * unreachable commit is expected after a rebase and has nothing to show. */
export function gitBaseRpc(directory: string, commit: string): Promise<string | null> {
	return projectRpc(
		(client, projectId) => client.gitBase(projectId, directory, commit),
		(reply) => {
			const r = reply as unknown as GitBaseReply;
			return r.baseline === "" ? null : r.baseline;
		},
	);
}

/** The browser's diff *directive* — the file list, statuses, and line counts
 * between two repository states under an absolute directory (see
 * GitDiffRequest). Content is fetched per file with `readFileRpc`. Returns
 * null on any failure — same graceful-failure contract as gitShowRpc. */
export function gitDiffRpc(
	directory: string,
	oldState: GitDiffState,
	newState: GitDiffState,
): Promise<GitDiffReply | null> {
	return projectRpc(
		(client, projectId) => client.gitDiff(projectId, directory, oldState, newState),
		(reply) => reply as unknown as GitDiffReply,
	);
}

/** Read one absolute path at one repository state (see ReadFileRequest).
 * Serves the browser's file pane and its review sections alike — an omitted
 * or `"worktree"` state is the live file, a pinned oid / `"head"` is a
 * commit's blob, `"index"` is the staged blob. Returns null on transport
 * failure; `absent` and `binary` come back as values, not failures. */
export function readFileRpc(path: string, state?: SnapshotState): Promise<SnapshotFile | null> {
	return projectRpc(
		(client, projectId) => client.readFile(projectId, path, state),
		(reply) => {
			const { id: _id, ok: _ok, ...file } = reply as unknown as ReadFileReply;
			return file as SnapshotFile;
		},
	);
}

/** List one absolute directory's immediate children at one repository state
 * (see ListDirectoryRequest). Returns null on transport failure; a missing
 * directory comes back as an `absent` listing, not a failure. */
export function listDirectoryRpc(path: string, state?: SnapshotState): Promise<DirectoryListing | null> {
	return projectRpc(
		(client, projectId) => client.listDirectory(projectId, path, state),
		(reply) => {
			const { id: _id, ok: _ok, ...listing } = reply as unknown as ListDirectoryReply;
			return listing as DirectoryListing;
		},
	);
}

/** Readings and Git directives are interpreted by the Worker serving one
 * Project (ADR 18): an absolute path is meaningless across execution
 * environments. The browser always acts for the Project the tab shows. */
function repoProjectId(): string | null {
	return getStore().getState().currentProjectId;
}

/** ADR 11: the Project home URL, for callers that need it without the hook. */
export { projectPath, sessionPath };
