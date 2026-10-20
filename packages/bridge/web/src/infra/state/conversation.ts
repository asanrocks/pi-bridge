// ============================================================================
// conversation — the browser's conversation-data owner (ADR 17 step 14).
//
// One controller per tab, re-bound to each connection's persistence client.
// It holds the selected session's conversation state (index, metadata,
// descriptions, payload bodies), drives description/payload demand, and
// republishes the decoded read-only Document into the store. Conversation
// wire frames never reach the store directly: the persistence client is the
// only writer behind `applyReplace`, and the legacy mirror is not a
// conversation owner on the reading path.
//
// Demand model (parity with the eager/lazy wire split it replaces):
//   - descriptions for every index entry, fetched in one batch (cache-first);
//   - bodies of text/image/tool-call blocks eagerly — the blocks the
//     transcript, action summaries, and recovery facts render from;
//   - thinking, tool-result content/details, and system sections on demand:
//     the pull queue's field paths arrive here and map to payload slots.
// Pending entries are watched (a live watch streams and ends at its seal);
// sealed slots are one-shot, cache-first reads.
//
// computeViewModel reuses previous turn/block VMs by value, so the per-pass
// decode (fresh entry objects each republish) does not break React identity
// preservation — only the changed content re-renders.
// ============================================================================

import type {
	BlockLayout,
	ConversationPersistence,
	CreationResolution,
	DescriptionAvailability,
	EntryReference,
	ImageContent,
	IndexDeltaObservation,
	IndexObservation,
	ModelRef,
	ObservationEvent,
	PayloadKey,
	PayloadRequest,
	PayloadResult,
	PullRequestItem,
	SessionHandle,
	SessionMetadata,
	SessionRef,
} from "../../../../src/core/index.ts";
import {
	applyIndexOps,
	BridgeClient,
	createPersistenceClient,
	payloadKeyOfFieldPath,
	payloadSlot,
} from "../../../../src/core/index.ts";
import { buildSessionDocument } from "../../../../src/viewmodel/projection.ts";
import { writeRoute } from "../lib/routes.ts";
import { rememberAddress } from "../persist/addressIndex.ts";
import { getSharedAddressIndex, getSharedPersistenceStorage } from "../persist/persistenceRuntime.ts";
import {
	clearSubmission,
	findSubmission,
	loadSubmissions,
	recordSubmission,
	restoreDraftIfVacant,
} from "../persist/submissions.ts";
import { getStore } from "./store.tsx";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface Conversation {
	readonly handle: SessionHandle;
	/** Bumped selection generation: async work captures it implicitly (the
	 * `current` check) and is dropped when a newer selection or a rebind
	 * supersedes it. */
	index: readonly EntryReference[];
	metadata: SessionMetadata;
	descriptions: Map<string, DescriptionAvailability>;
	/** Resolved bodies, keyed `payloadSlot(entryId, key)`. */
	payloads: Map<string, PayloadResult>;
	/** Slots with a one-shot fetch in flight (watches are in `watches`). */
	loadingSlots: Set<string>;
	/** Live watches this conversation owns, by slot. */
	watches: Map<string, () => void>;
	/** `false` while bound to the offline boot client: no demand may cross a
	 * transport that cannot answer. */
	wire: boolean;
	observeUnsubscribe: (() => void) | null;
}

/** Block types whose bodies the transcript renders without asking: text and
 * images are the message bodies, tool-call blocks carry the linkage (ids,
 * names) that summaries and recovery read. Thinking stays lazy. */
function eagerBlockType(type: BlockLayout["type"]): boolean {
	return type === "text" || type === "image" || type === "toolCall";
}

let persistence: ConversationPersistence | null = null;
let current: Conversation | null = null;

/** Republish coalescing: one store write per animation frame while visible,
 * ~1s while hidden — the token cadence must not become the render cadence. */
let republishScheduled = false;
let republishHideTimer: ReturnType<typeof setTimeout> | null = null;

/** True while a demand pass is running; events observed during a pass
 * schedule the next one. */
let demanding = false;
let demandDirty = false;

// ---------------------------------------------------------------------------
// Binding
// ---------------------------------------------------------------------------

/** Bind the controller to a connection's persistence client. A rebind drops
 * the previous conversation: its handles belong to the closed transport. The
 * store keeps the last painted document as a stale view until the route
 * re-opens. */
export function bindPersistence(next: ConversationPersistence | null): void {
	persistence = next;
	dropCurrent();
	if (next !== null) {
		// Each new connection resolves the durable submission records against
		// the daemon's receipts (ADR 17): a lost outcome is confirmed without a
		// resend, a rejection restores its draft, and a missing receipt stays
		// visibly unconfirmed.
		void resolvePendingSubmissions();
	}
}

export function getPersistence(): ConversationPersistence | null {
	return persistence;
}

function dropCurrent(): void {
	if (!current) return;
	current.observeUnsubscribe?.();
	for (const release of current.watches.values()) release();
	current.watches.clear();
	current.loadingSlots.clear();
	current = null;
}

/** The confirmed selection identity (ADR 17): attachment-bound commands carry
 * it so the host rejects a stale command before it can have any effect. */
export function currentSelectionId(): string | null {
	const state = persistence?.selection();
	return state !== undefined && state.state === "active" ? state.selectionId : null;
}

/** True while a selection outcome is unconfirmed: attachment-bound mutations
 * must not run. */
export function selectionFenced(): boolean {
	return persistence?.selection().state === "unconfirmed";
}

/** Reconcile an unconfirmed selection against the host (ADR 17). */
export function resolveSelectionFence(): Promise<unknown> {
	return persistence?.resolveSelection() ?? Promise.resolve(null);
}

// ---------------------------------------------------------------------------
// Boot: the local, network-free half
// ---------------------------------------------------------------------------

/** A transport that can never answer: it hosts the offline boot client. */
const offlineTransport = { send(): void {}, onMessage: null };

/**
 * Paint the route's session from local records, before and independent of the
 * wire. No-op when the address is unknown locally or nothing usable is
 * stored; the Launcher's down states then show while connecting. The handle
 * is bound to an offline client, so the paint demands nothing — bodies that
 * are not stored simply render as unfetched.
 */
export async function restoreLocalConversation(projectId: string, stem: string): Promise<boolean> {
	if (persistence !== null) return false; // a live connection owns the wire path
	const offline = createPersistenceClient(new BridgeClient(offlineTransport), {
		storage: await getSharedPersistenceStorage(),
		addressIndex: getSharedAddressIndex(),
	});
	let handle: SessionHandle | null = null;
	try {
		handle = await offline.restoreSession({ projectId, stem });
	} catch {
		return false;
	}
	if (!handle) return false;

	const store = getStore();
	// Race guard: the wire may have advanced while the storage read was in
	// flight — never let the cache overwrite wire data. Apply only when the
	// address is still unclaimed and nothing address-bearing has landed.
	const s = store.getState();
	if (!(s.currentProjectId === null && s.currentStem === null) || s.activeSessionId !== null) return false;

	const conv = adoptConversation(handle, { wire: false });
	try {
		const view = await handle.localView();
		if (current !== conv) return true; // superseded mid-read
		conv.index = view.index;
		conv.metadata = view.metadata;
		conv.descriptions = new Map(view.descriptions);
		conv.payloads = new Map(view.payloads);
	} catch {
		// A storage read failure leaves the hint-only paint.
	}
	republish();
	return true;
}

// ---------------------------------------------------------------------------
// Wire: selection, observation, demand
// ---------------------------------------------------------------------------

/**
 * Open a session address through the persistence protocol: read it (no
 * attach), select it (atomic, barrier-committed), and adopt it as the
 * conversation. Throws when the selection failed or was cancelled — the
 * caller decides the fallback; in those cases the previous selection was
 * preserved server-side.
 */
export async function openConversation(projectId: string, stem: string): Promise<void> {
	const p = persistence;
	if (!p) throw new Error("not connected");
	// An explicit navigation supersedes the in-flight create's view intent
	// (ADR 17): its queued selection is released; the sent creation keeps being
	// tracked and an admitted run stays openable.
	cancelPendingCreateView();
	const handle = await p.fetchSession({ projectId, stem });
	const result = await p.selectSession(handle);
	if (result.state === "selected") {
		const conv = adoptConversation(handle, { wire: true });
		scheduleDemand(conv);
		return;
	}
	if (result.state === "cancelled") throw new Error("selection cancelled");
	throw new Error(result.state === "failed" ? result.error : "selection outcome is unconfirmed");
}

/** Detach without cancelling the run (Project home, launcher). The previously
 * selected conversation is suspended server-side; local state is dropped. */
export async function detachConversation(): Promise<void> {
	const p = persistence;
	if (!p) return;
	cancelPendingCreateView();
	await p.selectSession(null);
	dropCurrent();
}

export interface CreateAndSelectOptions {
	images?: ImageContent[];
	model?: ModelRef;
	thinkingLevel?: string;
}

/** The Project-home create outcome (ADR 17). Admission is never conflated
 *  with selection: `ref` is present when the prompt was admitted but the new
 *  session is not the current view — never restore the draft for that
 *  outcome; the session must stay openable instead. */
export interface CreateOutcome {
	state: "admitted" | "rejected" | "unknown";
	error?: string;
	ref?: SessionRef;
}

/** The in-flight create-and-select's view intent. An explicit navigation
 *  during admission cancels it: the queued selection is released and the
 *  admitted run is left openable rather than hijacking the navigation. */
interface PendingCreate {
	projectId: string;
	cancelled: boolean;
	cancelReservation: () => void;
}

let pendingCreate: PendingCreate | null = null;

/** Cancel the in-flight create's view intent (ADR 17): the creation request
 *  itself is never retracted — admission keeps being tracked and an admitted
 *  run stays alive under the daemon's streaming/GC rules. */
export function cancelPendingCreateView(): void {
	if (pendingCreate === null) return;
	pendingCreate.cancelled = true;
	pendingCreate.cancelReservation();
}

const submissionPreview = (text: string): string => text.split("\n")[0].slice(0, 80);

/** Surface an admitted session that is not the current view: it stays
 *  openable from its origin surface (and from the active-session list). */
function noticeAdmittedUnopened(operationId: string, ref: SessionRef): void {
	if (current?.handle.ref.sessionId === ref.sessionId) return; // already the view
	getStore().getState().upsertSubmissionNotice({
		kind: "admitted-unopened",
		operationId,
		projectId: ref.projectId,
		stem: ref.stem,
		sessionId: ref.sessionId,
		at: Date.now(),
	});
}

/**
 * Create a session by admitting its first prompt, then select it (the
 * Project-home flow, ADR 17). The selection-queue position is reserved at
 * initiation, so a navigation issued while admission is in flight runs behind
 * this selection instead of being overtaken by it; a rejection or unknown
 * admission releases the position. The submission is recorded durably before
 * anything can drop the tab, and only the submitted draft revision is ever
 * consumed — an admitted prompt never returns as unsent.
 */
export async function createAndSelect(
	projectId: string,
	text: string,
	options: CreateAndSelectOptions = {},
): Promise<CreateOutcome> {
	const p = persistence;
	if (!p) throw new Error("not connected");
	const reservation = p.reserveSelection();
	const pending: PendingCreate = { projectId, cancelled: false, cancelReservation: () => reservation.cancel() };
	pendingCreate = pending;
	let reservationUsed = false;
	try {
		const operation = p.createSession(
			projectId,
			{ text, images: options.images },
			{
				model: options.model,
				thinkingLevel: options.thinkingLevel,
			},
		);
		// The durable record is written synchronously at initiation — the request
		// may already be on the wire, but a reload cannot land between these two
		// statements (ADR 17: the record precedes any await).
		recordSubmission({
			operationId: operation.operationId,
			projectId,
			scope: `p:${projectId}`,
			text,
			submittedAt: Date.now(),
		});

		const admission = await operation.admission;
		if (admission.state === "rejected") {
			clearSubmission(operation.operationId);
			// Restore the submitted text only where its revision still applies —
			// the component path restores the input; this covers a navigation away
			// during admission (the slot is vacant unless newer work exists).
			restoreDraftIfVacant({
				operationId: operation.operationId,
				projectId,
				scope: `p:${projectId}`,
				text,
				submittedAt: Date.now(),
			});
			return { state: "rejected", error: admission.error };
		}
		if (admission.state === "unknown") {
			// The record stands: a receipt query (reconnect or an explicit check)
			// resolves it without resending. Only surface the uncertainty while the
			// record actually exists — a concurrent resolution may have settled it.
			if (findSubmission(operation.operationId)) {
				getStore()
					.getState()
					.upsertSubmissionNotice({
						kind: "unconfirmed",
						operationId: operation.operationId,
						projectId,
						preview: submissionPreview(text),
						at: Date.now(),
					});
			}
			return { state: "unknown" };
		}

		// Admitted: the prompt is in. Consume the record — nothing after this
		// may restore the draft as unsent.
		clearSubmission(operation.operationId);
		const ref = admission.ref;
		rememberAddress(ref.projectId, ref.stem, ref.sessionId);
		if (pending.cancelled) {
			// View intent was cancelled during admission: the run stands and the
			// session stays openable, but nothing is selected for it.
			noticeAdmittedUnopened(operation.operationId, ref);
			return { state: "admitted", ref };
		}
		let target = admission.session;
		if (!target) {
			// Admission is confirmed but the handle read was lost; try once more
			// on the live transport before leaving the session unopened.
			target = await p.fetchSession({ projectId: ref.projectId, stem: ref.stem }).catch(() => null);
		}
		if (!target) {
			noticeAdmittedUnopened(operation.operationId, ref);
			return { state: "admitted", ref };
		}
		reservationUsed = true;
		const result = await reservation.select(target);
		if (result.state === "selected") {
			const conv = adoptConversation(target, { wire: true });
			scheduleDemand(conv);
			return { state: "admitted" };
		}
		// The prompt is admitted; a failed or cancelled selection is not a failed
		// submission. One plain open, then the openable notice — never the draft.
		if (pendingCreate === pending) pendingCreate = null; // our own open is not a cancel
		try {
			await openConversation(ref.projectId, ref.stem);
			return { state: "admitted" };
		} catch {
			noticeAdmittedUnopened(operation.operationId, ref);
			return { state: "admitted", ref };
		}
	} finally {
		if (!reservationUsed) reservation.cancel();
		if (pendingCreate === pending) pendingCreate = null;
	}
}

// ---------------------------------------------------------------------------
// Submission resolution (ADR 17)
// ---------------------------------------------------------------------------

const checksInFlight = new Set<string>();

/** Resolve every durable submission record against the daemon's receipts:
 *  admitted records are cleared and surfaced as openable (unless already the
 *  view), rejected records restore their draft where the revision still
 *  applies, and unresolved records stay visibly unconfirmed. */
export async function resolvePendingSubmissions(): Promise<void> {
	for (const record of loadSubmissions()) {
		await checkSubmission(record.operationId);
	}
}

/** Query one submission's receipt. No path here resends the prompt. */
export async function checkSubmission(operationId: string): Promise<CreationResolution | null> {
	const p = persistence;
	if (!p) return null;
	const record = findSubmission(operationId);
	if (!record) return null;
	if (checksInFlight.has(operationId)) return null;
	checksInFlight.add(operationId);
	try {
		let resolution: CreationResolution;
		try {
			resolution = await p.resolveCreation(operationId);
		} catch {
			return null; // transport dead: the next connection retries
		}
		if (resolution.state === "pending" || resolution.state === "unknown") {
			// Still genuinely unresolved — a missing receipt (e.g. after a daemon
			// restart) is uncertainty, never a rejection (ADR 17).
			getStore()
				.getState()
				.upsertSubmissionNotice({
					kind: "unconfirmed",
					operationId,
					projectId: record.projectId,
					preview: submissionPreview(record.text),
					at: Date.now(),
				});
			return resolution;
		}
		clearSubmission(operationId);
		const store = getStore().getState();
		store.dropSubmissionNotice(operationId);
		if (resolution.state === "rejected") {
			restoreDraftIfVacant(record);
		} else {
			rememberAddress(resolution.ref.projectId, resolution.ref.stem, resolution.ref.sessionId);
			noticeAdmittedUnopened(operationId, resolution.ref);
		}
		return resolution;
	} finally {
		checksInFlight.delete(operationId);
	}
}

/** Acknowledge an unconfirmed submission as lost (ADR 17): the uncertainty is
 *  resolved by the user, not by a receipt. The recorded text returns to the
 *  composer only when no newer work occupies it — on the project home the
 *  input is the carrier (a non-empty input means newer work, and writing the
 *  slot beneath it would displace that work on the next reload); away from
 *  it, the draft slot is the carrier. */
export function moveSubmissionToDraft(operationId: string): void {
	const record = findSubmission(operationId);
	if (!record) return;
	clearSubmission(operationId);
	getStore().getState().dropSubmissionNotice(operationId);
	const store = getStore().getState();
	const onProjectHome =
		store.currentProjectId === record.projectId && store.currentStem === null && store.activeSessionId === null;
	if (onProjectHome) {
		const draftEmpty =
			store.draft.kind === "idle" || (store.draft.kind === "compose" && store.draft.text.trim() === "");
		if (draftEmpty) store.setDraft({ kind: "compose", text: record.text });
	} else {
		restoreDraftIfVacant(record);
	}
}

// ---------------------------------------------------------------------------
// Adoption and observation
// ---------------------------------------------------------------------------

function adoptConversation(handle: SessionHandle, options: { wire: boolean }): Conversation {
	dropCurrent();
	const snapshot = handle.snapshot();
	const conv: Conversation = {
		handle,
		index: snapshot.index,
		metadata: snapshot.metadata,
		descriptions: new Map(),
		payloads: new Map(),
		loadingSlots: new Set(),
		watches: new Map(),
		wire: options.wire,
		observeUnsubscribe: null,
	};
	current = conv;

	const store = getStore();
	const ref = handle.ref;
	// Address first, then the id: setCurrentSession unbinds a stale id on an
	// address change, so the pair must land in this order.
	store.getState().setCurrentSession(ref.projectId, ref.stem);
	store.getState().setActiveSessionId(ref.sessionId);
	// Opening the session resolves its own admitted-unopened notice (if any).
	store.getState().dropSubmissionNoticesForSession(ref.sessionId);
	rememberAddress(ref.projectId, ref.stem, ref.sessionId);
	if (!store.getState().addressViaAlias) {
		writeRoute({ kind: "session", projectId: ref.projectId, stem: ref.stem });
	}
	// A different session's conversation must not linger under the new address
	// while its descriptions load; a same-session re-adopt (reconnect) keeps
	// the painted document as the stale view.
	if (store.getState().activeSessionId !== ref.sessionId) {
		store.getState().clearDocument();
	}
	if (options.wire) {
		conv.observeUnsubscribe = handle.observe((event) => onConversationEvent(conv, event));
	}
	return conv;
}

function onConversationEvent(conv: Conversation, event: ObservationEvent): void {
	// A superseded conversation's events are dropped wholesale.
	if (current !== conv) return;
	if (event.type === "snapshot") {
		conv.index = event.snapshot.index;
		conv.metadata = event.snapshot.metadata;
	} else if (event.type === "index" || event.type === "index_delta") {
		applyIndex(conv, event);
	} else if (event.type === "metadata") {
		conv.metadata = event.metadata;
	} else if (event.type === "availability") {
		if (event.description === null) {
			conv.descriptions.delete(event.entryId);
			dropEntryPayloads(conv, event.entryId);
			releaseEntryWatches(conv, event.entryId);
		} else {
			// A revision change alone does not drop the held bodies: the
			// watch/fetch that demanded them keeps delivering at the new
			// revision, and a provisional id that seals is invalidated by the
			// index diff (it leaves the index).
			conv.descriptions.set(event.entryId, event.description);
		}
	} else if (event.type === "seal") {
		const reference = event.reference;
		conv.descriptions.set(reference.id, { state: "available", description: event.description });
		for (const value of event.values) {
			conv.payloads.set(payloadSlot(reference.id, value.key), {
				state: "available",
				revision: 0,
				value: value.value,
			});
		}
		for (const key of event.removedKeys) conv.payloads.delete(payloadSlot(reference.id, key));
	} else if (event.type === "pending") {
		// Content-only progress: the index delta already carried the revision and
		// the payload watch delivered the body. Nothing to apply here.
	} else if (event.type === "abandoned") {
		for (const id of event.entryIds) {
			conv.descriptions.delete(id);
			dropEntryPayloads(conv, id);
			releaseEntryWatches(conv, id);
		}
	}
	// source_failure: the painted document stands; disposal UX is later work.
	scheduleDemand(conv);
	scheduleRepublish();
}

/** Swap the index, dropping state for ids that left it (a sealed provisional
 * id vanishes; its durable id arrives in the same transaction). */
function applyIndex(conv: Conversation, change: IndexObservation | IndexDeltaObservation): void {
	const index = change.type === "index" ? change.index : applyIndexOps(conv.index, change.ops);
	const alive = new Set(index.map((reference) => reference.id));
	for (const reference of conv.index) {
		if (!alive.has(reference.id)) {
			conv.descriptions.delete(reference.id);
			dropEntryPayloads(conv, reference.id);
			releaseEntryWatches(conv, reference.id);
		}
	}
	conv.index = index;
}

function dropEntryPayloads(conv: Conversation, entryId: string): void {
	const prefix = `${entryId}\u0000`;
	for (const key of [...conv.payloads.keys()]) {
		if (key.startsWith(prefix)) conv.payloads.delete(key);
	}
}

/** Cancel the live demand for one entry. A watch's release is owned until the
 * watch ends: a delivery does not end it (only a terminal result does), so
 * dropping the handle on every frame would orphan live server demand. */
function releaseEntryWatches(conv: Conversation, entryId: string): void {
	const prefix = `${entryId}\u0000`;
	for (const [slot, release] of [...conv.watches]) {
		if (!slot.startsWith(prefix)) continue;
		conv.watches.delete(slot);
		release();
	}
}

/** True once a live watch for this slot has delivered its terminal result:
 * `failed`/`removed`, or an available value for an entry that is no longer
 * pending. */
function watchEnded(conv: Conversation, entryId: string, result: PayloadResult): boolean {
	if (result.state === "failed" || result.state === "removed") return true;
	if (result.state !== "available") return false;
	const reference = conv.index.find((candidate) => candidate.id === entryId);
	return reference === undefined || reference.state === "sealed";
}

// ---------------------------------------------------------------------------
// Demand
// ---------------------------------------------------------------------------

function scheduleDemand(conv: Conversation): void {
	if (current !== conv || !conv.wire) return;
	if (demanding) {
		demandDirty = true;
		return;
	}
	demanding = true;
	void ensureDemand(conv).finally(() => {
		demanding = false;
		if (demandDirty) {
			demandDirty = false;
			if (current !== null) scheduleDemand(current);
		}
	});
}

/**
 * One demand pass: fetch missing descriptions in one batch, then demand the
 * eager bodies. Slots already held, in flight, or watched are skipped.
 */
async function ensureDemand(conv: Conversation): Promise<void> {
	if (current !== conv || !conv.wire) return;
	// Descriptions for every index entry: the decoded Document carries the
	// whole session (branch graph, git stamps, history), like the snapshot it
	// replaces.
	const missing: EntryReference[] = [];
	for (const reference of conv.index) {
		const held = conv.descriptions.get(reference.id);
		if (held === undefined || held.state === "loading") missing.push(reference);
	}
	if (missing.length > 0) {
		try {
			const snapshots = await conv.handle.fetchEntries(missing);
			if (current !== conv) return;
			for (const snapshot of snapshots) {
				conv.descriptions.set(snapshot.reference.id, { state: "available", description: snapshot.description });
			}
			// References that no longer match their request are simply absent;
			// the next pass re-demands them against the current index.
		} catch {
			// A failed batch leaves those entries unfetched; the next
			// transaction or pull tick re-demands.
		}
	}

	// Eager bodies, scoped to the rendered path: text/image/tool-call blocks of
	// the entries the transcript actually shows. Demanding the whole index would
	// fetch every branch's bodies, one request per slot.
	const requests: PayloadRequest[] = [];
	for (const reference of renderedPath(conv)) {
		const availability = conv.descriptions.get(reference.id);
		if (availability === undefined || availability.state !== "available") continue;
		for (const slot of availability.description.layout) {
			if (!eagerBlockType(slot.type)) continue;
			const key = payloadSlot(reference.id, slot.key);
			if (conv.payloads.has(key) || conv.loadingSlots.has(key) || conv.watches.has(key)) continue;
			// A pending body streams, so it needs a watch; only sealed values are
			// one-shot reads and can ride the batch.
			if (reference.state === "pending") {
				demandSlot(conv, reference, slot.key);
				continue;
			}
			requests.push({ reference, key: slot.key });
		}
	}
	if (requests.length === 0) return;
	for (const request of requests) conv.loadingSlots.add(payloadSlot(request.reference.id, request.key));
	try {
		// One request for the whole read set.
		const replies = await conv.handle.fetchPayloads(requests);
		if (current !== conv) return;
		for (const reply of replies) conv.payloads.set(payloadSlot(reply.entryId, reply.key), reply.result);
		scheduleRepublish();
	} catch {
		// A failed batch leaves those slots unfetched; the next transaction or
		// pull tick re-demands them.
	} finally {
		for (const request of requests) conv.loadingSlots.delete(payloadSlot(request.reference.id, request.key));
	}
}

/** Root → leaf ancestry for the rendered leaf: the transcript's entries, and
 * therefore the entries whose bodies are eager. A branch peek re-targets it. */
function renderedPath(conv: Conversation): readonly EntryReference[] {
	const leafId = getStore().getState().renderLeafId ?? conv.metadata.leafId;
	const byId = new Map(conv.index.map((reference) => [reference.id, reference]));
	const path: EntryReference[] = [];
	let cursor = leafId;
	const seen = new Set<string>();
	while (cursor !== null && !seen.has(cursor)) {
		seen.add(cursor);
		const reference = byId.get(cursor);
		if (!reference) break;
		path.push(reference);
		cursor = reference.parentId;
	}
	return path.reverse();
}

/** Demand one payload slot: a live watch while the entry is pending, a
 * one-shot (cache-first) fetch once sealed. A failed fetch is recorded so it
 * is not retried every render; a revision change drops it and re-demands. */
function demandSlot(conv: Conversation, reference: EntryReference, key: PayloadKey): void {
	if (current !== conv || !conv.wire) return;
	const slot = payloadSlot(reference.id, key);
	if (conv.payloads.has(slot) || conv.loadingSlots.has(slot) || conv.watches.has(slot)) return;
	const deliver = (result: PayloadResult): void => {
		if (current !== conv) return;
		conv.payloads.set(slot, result);
		scheduleRepublish();
	};
	if (reference.state === "pending") {
		const release = conv.handle.watchPayload(reference, key, (result) => {
			deliver(result);
			// Keep the release: a streamed delivery does not end the watch, so this
			// owner must still be able to cancel it on teardown.
			if (watchEnded(conv, reference.id, result)) conv.watches.delete(slot);
		});
		conv.watches.set(slot, release);
	} else {
		conv.loadingSlots.add(slot);
		void conv.handle
			.fetchPayload(reference, key)
			.then(deliver)
			.catch(() => {
				if (current !== conv) return;
				conv.payloads.set(slot, { state: "failed", revision: 0, error: "fetch failed" });
				scheduleRepublish();
			})
			.finally(() => {
				conv.loadingSlots.delete(slot);
			});
	}
}

/**
 * The pull queue's destination (ADR 17): the ViewModel declares lazy demand in
 * field paths; each maps to one payload slot. Thinking, tool-result bodies,
 * and system sections arrive here — never through the legacy `pull` verb.
 */
export function demandPulls(items: readonly PullRequestItem[]): void {
	const conv = current;
	if (!conv || !conv.wire) return;
	for (const item of items) {
		const key = payloadKeyOfFieldPath(item.fieldPath);
		if (key === undefined) continue;
		const reference = conv.index.find((candidate) => candidate.id === item.entryId);
		if (!reference) continue;
		demandSlot(conv, reference, key);
	}
}

// ---------------------------------------------------------------------------
// Republish
// ---------------------------------------------------------------------------

function scheduleRepublish(): void {
	if (republishScheduled || republishHideTimer !== null) return;
	if (typeof document !== "undefined" && document.hidden) {
		republishHideTimer = setTimeout(() => {
			republishHideTimer = null;
			republish();
		}, 1000);
		return;
	}
	republishScheduled = true;
	requestAnimationFrame(() => {
		republishScheduled = false;
		republish();
	});
}

function republish(): void {
	const conv = current;
	if (!conv) return;
	const store = getStore();
	const view = buildSessionDocument({
		metadata: conv.metadata,
		index: conv.index,
		descriptions: conv.descriptions,
		payloads: conv.payloads,
		allowMissingPayloads: true,
		// The rendered-leaf override (a read-only branch peek) re-projects the
		// same conversation data; null follows the live leaf.
		leafId: store.getState().renderLeafId,
	});
	if (view.document === null) {
		// Loading (or failed) required descriptions: keep the previous paint
		// rather than an empty transcript.
		return;
	}
	store.getState().applyReplace(view.document);
	// Components re-declare their lazy demand against the new document.
	store.getState().bumpPullTick();
}

// A rendered-leaf change (branch peek) re-projects the same data.
let subscribed = false;

/** Subscribe the controller to rendered-leaf changes (branch peeking). Called
 * once at app mount. */
export function initConversationController(): () => void {
	if (subscribed) return () => {};
	subscribed = true;
	const unsubscribe = getStore().subscribe((state, prev) => {
		if (state.renderLeafId !== prev.renderLeafId) {
			// A peek re-targets the rendered path, so its eager bodies must be
			// demanded for the branch now on screen.
			if (current) scheduleDemand(current);
			scheduleRepublish();
		}
	});
	return () => {
		subscribed = false;
		unsubscribe();
	};
}
