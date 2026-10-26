// ============================================================================
// In-process Worker link — adapts a Worker to the Daemon-facing contract.
//
// A Worker's own methods are partly synchronous (a Session page is built from
// a scan it already performed, and an active snapshot is in-memory state). The
// link contract is uniformly asynchronous because a remote Worker answers over
// a socket. This adapter is the only place that difference is visible, so
// routing code has one shape and never branches on locality.
//
// Observation acquisition, cancellation, and command holds belong to the
// Worker; this adapter forwards them. That keeps the ownership contract
// identical to the serialized remote link, where the same lease crosses a
// socket.
// ============================================================================

import type {
	DirectoryListing,
	GitDiffFileStat,
	ImageContent,
	ModelRef,
	ObservationFrame,
	OperationTarget,
	SessionInfo,
	SessionListCursor,
	SessionRef,
	SnapshotFile,
} from "../core/index.ts";
import type { Worker } from "./worker.ts";
import type { ObservationLease, ObservationRequest, WorkerEvent, WorkerInfo, WorkerLink } from "./worker-link.ts";

export class LocalWorkerLink implements WorkerLink {
	private worker: Worker;

	constructor(worker: Worker) {
		this.worker = worker;
	}

	observeSession(request: ObservationRequest, sink: (frame: ObservationFrame) => void): ObservationLease {
		// One implementation, in the Worker: acquisition, cancellation, and cleanup
		// do not depend on locality, so this adapter only forwards the lease.
		return this.worker.observeSession(request.target.projectId, request.target.stem, request.cursor, sink);
	}

	async createSession(
		projectId: string,
		text: string,
		options?: { images?: ImageContent[]; model?: ModelRef; thinkingLevel?: string },
	): Promise<SessionRef> {
		return this.worker.createSession(projectId, text, options);
	}

	closeSession(projectId: string, stem: string): Promise<void> {
		return this.worker.closeSession(projectId, stem);
	}

	archiveSession(projectId: string, stem: string): Promise<void> {
		return this.worker.archiveSession(projectId, stem);
	}

	prompt(target: OperationTarget, text: string, images?: ImageContent[]): Promise<void> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.prompt(text, images));
	}

	abort(target: OperationTarget): Promise<void> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.abort());
	}

	discardSteer(target: OperationTarget): Promise<void> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.discardSteer());
	}

	setModel(target: OperationTarget, provider: string, modelId: string): Promise<void> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.setModel(provider, modelId));
	}

	setThinkingLevel(target: OperationTarget, level: string): Promise<void> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.setThinkingLevel(level));
	}

	renameSession(target: OperationTarget, name: string): Promise<void> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.renameSession(name));
	}

	setLabel(target: OperationTarget, entryId: string, label: string): Promise<void> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.setLabel(entryId, label));
	}

	navigate(target: OperationTarget, entryId: string | null): Promise<void> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.navigate(entryId));
	}

	recoverTurn(target: OperationTarget): Promise<"retry" | "continue"> {
		return this.worker.withSession(target.projectId, target.stem, (access) => access.recoverTurn());
	}

	gitShow(target: OperationTarget, commit: string): Promise<{ output: string; truncated: boolean }> {
		return this.worker.withSession(target.projectId, target.stem, (access) =>
			this.worker.gitShow(commit, access.cwd),
		);
	}

	async listSessions(
		projectId: string,
		max?: number,
		cursor?: SessionListCursor | null,
	): Promise<{ sessions: SessionInfo[]; hasMore: boolean; nextCursor?: SessionListCursor }> {
		const page = this.worker.listSessions(projectId, max, cursor);
		return page.nextCursor
			? { ...page, nextCursor: page.nextCursor }
			: { sessions: page.sessions, hasMore: page.hasMore };
	}

	async listActiveSessions(): Promise<SessionInfo[]> {
		return this.worker.listActiveSessions();
	}

	info(): Promise<WorkerInfo> {
		return this.worker.info();
	}

	setModelPinned(provider: string, modelId: string, pinned: boolean): Promise<void> {
		return this.worker.setModelPinned(provider, modelId, pinned);
	}

	async listFiles(prefix: string, projectId: string): Promise<Array<{ path: string; isDirectory: boolean }>> {
		return this.worker.listFiles(prefix, projectId);
	}

	readFile(path: string, state?: string): Promise<SnapshotFile> {
		return this.worker.readFile(path, state);
	}

	listDirectory(path: string, state?: string): Promise<DirectoryListing> {
		return this.worker.listDirectory(path, state);
	}

	gitBase(directory: string, commit: string): Promise<{ baseline: string }> {
		return this.worker.gitBase(directory, commit);
	}

	gitDiff(
		directory: string,
		oldState: string,
		newState: string,
	): Promise<{ files: GitDiffFileStat[]; filesOmitted?: number; untrackedOmitted: number }> {
		return this.worker.gitDiff(directory, oldState, newState);
	}

	onEvent(listener: (event: WorkerEvent) => void): () => void {
		return this.worker.onEvent(listener);
	}

	dispose(): Promise<void> {
		return this.worker.dispose();
	}
}
