// ============================================================================
// Portable persistence client (ADR 17) — browser-safe.
//
// Implements the conversation-persistence contracts over a BridgeClient:
// fetchSession/selectSession/createSession plus a SessionHandle that owns
// entries, payloads, watches, and observation. References and descriptions are
// derived from the mirror with the pure derivation functions; the index is
// recomputed on every push.
//
// Local storage (a later slice) plugs in behind the same handle; full selection
// cancellation and the creation-receipt lifecycle are later slices too.
// ============================================================================

import type { BridgeClient } from "./client.ts";
import type {
	ConversationPersistence,
	CreateSessionOptions,
	CreationAdmission,
	EntryReference,
	EntrySnapshot,
	FirstPrompt,
	ObservationEvent,
	ObservationSnapshot,
	PayloadKey,
	PayloadResult,
	ReleaseWatch,
	SessionHandle,
	SessionMetadata,
	Unsubscribe,
} from "./persistence.ts";
import { deriveIndex } from "./persistence-derive.ts";
import { createWatchRegistry } from "./persistence-watch.ts";
import type { Document, SessionAddress, SessionRef } from "./types.ts";

type SessionFrame =
	| { kind: "replace"; session: SessionRef; document: Document }
	| { kind: "patch"; session?: SessionRef; ops: unknown[] };

function metadataOf(ref: SessionRef, document: Document): SessionMetadata {
	const status = document.status;
	return {
		ref,
		name: status.name,
		model: status.model,
		thinkingLevel: status.thinkingLevel,
		isStreaming: status.isStreaming,
		isCompacting: status.isCompacting,
		stats: status.stats,
		contextUsage: status.contextUsage,
		pendingSteer: status.pendingSteer,
		recoverableTurn: status.recoverableTurn ?? null,
		freshness: "current",
	};
}

function waitForSessionFrame(
	client: BridgeClient,
	match: (session: SessionRef) => boolean,
	timeoutMs: number,
): Promise<SessionRef> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			release();
			reject(new Error("Timed out waiting for the session's initial sync"));
		}, timeoutMs);
		const release = client.addPushListener((msg) => {
			const frame = msg as unknown as SessionFrame;
			if ((frame.kind === "replace" || frame.kind === "patch") && frame.session && match(frame.session)) {
				clearTimeout(timer);
				release();
				resolve(frame.session);
			}
		});
	});
}

class Handle implements SessionHandle {
	readonly address: SessionAddress;
	readonly ref: SessionRef;

	private readonly client: BridgeClient;
	private index: readonly EntryReference[] = [];
	private metadata: SessionMetadata;
	private generation = 0;
	private readonly releasePush: () => void;
	private readonly watchers = createWatchRegistry({
		start: async (entryId, key) => {
			const reply = (await this.client.fetchPayload(entryId, key)) as unknown as {
				result?: PayloadResult;
				error?: string;
			};
			return reply.result ?? { state: "failed", revision: 0, error: String(reply.error ?? "fetchPayload failed") };
		},
		stop: () => {},
	});

	constructor(client: BridgeClient, address: SessionAddress, ref: SessionRef) {
		this.client = client;
		this.address = address;
		this.ref = ref;
		this.metadata = metadataOf(ref, client.mirror.document);
		this.releasePush = client.addPushListener(() => {
			void this.refresh();
		});
		void this.refresh();
	}

	private async refresh(): Promise<void> {
		const generation = ++this.generation;
		const document = this.client.mirror.document;
		const derived = await deriveIndex(this.ref.sessionId, Object.values(document.entries));
		if (generation !== this.generation) return;
		this.index = derived.references;
		this.metadata = metadataOf(this.ref, document);
	}

	snapshot(): ObservationSnapshot {
		return { metadata: this.metadata, index: this.index };
	}

	async fetchEntries(references: readonly EntryReference[]): Promise<readonly EntrySnapshot[]> {
		const reply = (await this.client.fetchEntries(references.map((reference) => reference.id))) as unknown as {
			entries?: EntrySnapshot[];
			error?: string;
		};
		if (!reply.entries) throw new Error(String(reply.error ?? "fetchEntries failed"));
		return reply.entries;
	}

	async fetchPayload(reference: EntryReference, key?: PayloadKey): Promise<PayloadResult> {
		const reply = (await this.client.fetchPayload(reference.id, key)) as unknown as {
			result?: PayloadResult;
			error?: string;
		};
		return reply.result ?? { state: "failed", revision: 0, error: String(reply.error ?? "fetchPayload failed") };
	}

	watchPayload(
		reference: EntryReference,
		key: PayloadKey | undefined,
		listener: (result: PayloadResult) => void,
	): ReleaseWatch {
		return this.watchers.watch(reference.id, key, listener);
	}

	observe(listener: (event: ObservationEvent) => void): Unsubscribe {
		let lastIndex = this.index;
		let lastMetadata = this.metadata;
		listener({ type: "snapshot", snapshot: this.snapshot() });
		const release = this.client.addPushListener(() => {
			void this.refresh().then(() => {
				if (this.index !== lastIndex) {
					lastIndex = this.index;
					listener({ type: "index", index: this.index });
				}
				if (this.metadata !== lastMetadata) {
					lastMetadata = this.metadata;
					listener({ type: "metadata", metadata: this.metadata });
				}
			});
		});
		return release;
	}

	release(): void {
		this.watchers.releaseAll();
		this.releasePush();
	}
}

export interface PersistenceClientOptions {
	/** Wait for the address-bearing initial sync when opening. Default 10s. */
	openTimeoutMs?: number;
}

/**
 * The application's conversation-data boundary over one BridgeClient. Selecting
 * a session opens and attaches it; `fetchSession` resolves a handle without
 * changing the tracked selection.
 */
export function createPersistenceClient(
	client: BridgeClient,
	options: PersistenceClientOptions = {},
): ConversationPersistence {
	let selected: Handle | null = null;
	let generation = 0;
	const operations = new Set<string>();
	const admissions = new Map<string, CreationAdmission>();
	let operationCounter = 0;

	const open = async (address: SessionAddress): Promise<Handle> => {
		const frame = waitForSessionFrame(
			client,
			(session) => session.projectId === address.projectId && session.stem === address.stem,
			options.openTimeoutMs ?? 10_000,
		);
		const reply = await client.openSession(address.projectId, address.stem);
		if (!reply.ok) throw new Error(String(reply.error ?? "openSession failed"));
		const ref = await frame;
		return new Handle(client, address, ref);
	};

	return {
		async fetchSession(address) {
			return open(address);
		},

		selected() {
			return selected;
		},

		async selectSession(session) {
			const previous = selected;
			if (session === null) {
				selected = null;
				previous?.release();
				await client.detach();
				return { state: "detached", previous };
			}
			selected = session as Handle;
			generation++;
			return { state: "selected", session, generation };
		},

		createSession(projectId: string, firstPrompt: FirstPrompt, createOptions?: CreateSessionOptions) {
			const operationId = `op-${++operationCounter}`;
			operations.add(operationId);
			const admission = (async (): Promise<CreationAdmission> => {
				const reply = await client.newSession(projectId, firstPrompt.text, {
					images: firstPrompt.images ? [...firstPrompt.images] : undefined,
					model: createOptions?.model,
					thinkingLevel: createOptions?.thinkingLevel,
				});
				if (!reply.ok) {
					const rejected: CreationAdmission = {
						state: "rejected",
						error: String(reply.error ?? "admission failed"),
					};
					admissions.set(operationId, rejected);
					return rejected;
				}
				const ref = reply.session as unknown as SessionRef | undefined;
				if (!ref) {
					const unknown: CreationAdmission = { state: "unknown", operationId, reason: "confirmation_lost" };
					admissions.set(operationId, unknown);
					return unknown;
				}
				const handle = new Handle(client, { projectId, stem: ref.stem }, ref);
				const admitted: CreationAdmission = { state: "admitted", ref, session: handle };
				admissions.set(operationId, admitted);
				return admitted;
			})();
			return { operationId, admission };
		},

		async resolveCreation(operationId) {
			const admission = admissions.get(operationId);
			if (admission) return admission;
			if (operations.has(operationId)) return { state: "pending" };
			return { state: "unknown", operationId, reason: "receipt_missing" };
		},
	};
}
