// ============================================================================
// Projection readiness (ADR 17 step 11) — browser-safe, pure.
//
// Every projection declares the descriptions it needs, exposes loading or
// failed state until they arrive, and never invents data: a missing
// description cannot become an absent label, an empty assistant, or a healthy
// recovery result. `buildSessionDocument` decodes the references, descriptions,
// and fetched payloads into the read-only Document the existing ViewModel
// consumes; it returns null (with the missing set) rather than a Document with
// fabricated bodies.
//
// The decoded Document is a derived value: it is never written back, and the
// persistence client stays the only conversation owner.
// ============================================================================

import type {
	BlockLayout,
	Content,
	DescriptionAvailability,
	Document,
	Entry,
	EntryDescription,
	EntryReference,
	EntryRole,
	JsonValue,
	PayloadKey,
	PayloadResult,
	RecoverableTurnInfo,
	SessionMetadata,
	Status,
	ToolCallLinkage,
} from "../core/index.ts";
import {
	contentPayloadKey,
	payloadSlot,
	type RecoverableFacts,
	recoverableTurnFromFacts,
	requiredPayloadKeys,
	SYSTEM_SECTIONS_PAYLOAD_KEY,
	TOOL_RESULT_CONTENT_PAYLOAD_KEY,
	TOOL_RESULT_DETAILS_PAYLOAD_KEY,
} from "../core/index.ts";

/** Which consumer's requirements gate a projection. */
export type ProjectionKind = "transcript" | "recovery" | "history";

export interface IndexedSession {
	/** The complete lightweight membership, in file order. */
	readonly index: readonly EntryReference[];
	/** What is locally known about each entry. Absent means not fetched yet. */
	readonly descriptions: ReadonlyMap<string, DescriptionAvailability>;
}

export function referenceOf(session: IndexedSession, id: string): EntryReference | undefined {
	return session.index.find((reference) => reference.id === id);
}

/** Root → leaf ancestry, resolved through `parentId`. Stops at a missing link
 * (a truncated local index) rather than inventing a parent. */
export function ancestryPath(session: IndexedSession, leafId: string | null): readonly EntryReference[] {
	const path: EntryReference[] = [];
	let cursor = leafId;
	while (cursor !== null) {
		const reference = referenceOf(session, cursor);
		if (!reference) break;
		path.push(reference);
		cursor = reference.parentId;
	}
	return path.reverse();
}

/** The entries a transcript renders: the leaf path in order. */
export function transcriptEntries(session: IndexedSession, leafId: string | null): readonly EntryReference[] {
	return ancestryPath(session, leafId);
}

/** The tail run: the leaf path after the last run-starting entry (user message,
 * context custom message, branch summary, compaction). */
export function tailRun(session: IndexedSession, leafId: string | null): readonly EntryReference[] {
	const path = ancestryPath(session, leafId);
	let start = 0;
	for (let i = 0; i < path.length; i++) {
		if (isRunStart(path[i] as EntryReference)) start = i + 1;
	}
	return path.slice(start);
}

function isRunStart(reference: EntryReference): boolean {
	if (reference.kind === "message") return reference.role === "user";
	return reference.kind === "custom_message" || reference.kind === "branch_summary" || reference.kind === "compaction";
}

/**
 * The entry ids a projection needs descriptions for. History needs every user
 * message and every label entry — including off-path ones, because ancestry
 * alone cannot tell which label currently applies.
 */
export function requiredEntryIds(
	kind: ProjectionKind,
	session: IndexedSession,
	options: { leafId?: string | null } = {},
): readonly string[] {
	const leafId = options.leafId !== undefined ? options.leafId : null;
	if (kind === "transcript") return transcriptEntries(session, leafId).map((reference) => reference.id);
	if (kind === "recovery") return tailRun(session, leafId).map((reference) => reference.id);
	return session.index
		.filter((reference) => (reference.kind === "message" && reference.role === "user") || reference.kind === "label")
		.map((reference) => reference.id);
}

/** A description is usable only when it describes the exact revision the index
 * holds: a changed representation or an older pending revision cannot fill it. */
export function descriptionFits(description: DescriptionAvailability, reference: EntryReference): boolean {
	if (description.state !== "available") return false;
	const value = description.description;
	if (value.id !== reference.id || value.state !== reference.state) return false;
	if (reference.state === "sealed" && value.state === "sealed") {
		return value.representation === reference.representation;
	}
	if (reference.state === "pending" && value.state === "pending") {
		return value.revision === reference.revision;
	}
	return false;
}

export interface ProjectionReadiness {
	/** `failed` when any required description failed or mismatched its
	 * reference; `loading` while any is absent or in flight; `ready` only when
	 * every required description is usable. */
	readonly state: "loading" | "ready" | "failed";
	readonly missing: readonly string[];
	readonly failed: readonly string[];
}

export function projectionReadiness(
	kind: ProjectionKind,
	session: IndexedSession,
	options: { leafId?: string | null } = {},
): ProjectionReadiness {
	const missing: string[] = [];
	const failed: string[] = [];
	for (const id of requiredEntryIds(kind, session, options)) {
		const reference = referenceOf(session, id);
		if (!reference) continue;
		const availability = session.descriptions.get(id);
		if (availability === undefined || availability.state === "loading") {
			missing.push(id);
			continue;
		}
		if (availability.state === "failed" || !descriptionFits(availability, reference)) failed.push(id);
	}
	return { state: failed.length > 0 ? "failed" : missing.length > 0 ? "loading" : "ready", missing, failed };
}

/** The descriptions to fetch next for one projection (a batch). */
export function pendingDescriptionIds(
	kind: ProjectionKind,
	session: IndexedSession,
	options?: { leafId?: string | null },
): readonly string[] {
	const readiness = projectionReadiness(kind, session, options);
	return [...readiness.missing, ...readiness.failed];
}

// ---------------------------------------------------------------------------
// History rows — topology from the index, text from descriptions
// ---------------------------------------------------------------------------

export interface HistoryRow {
	readonly id: string;
	readonly role: EntryRole | null;
	readonly parentId: string | null;
	readonly timestamp: string | null;
	/** File position when sealed; null while pending. */
	readonly ord: number | null;
	/** First-line preview from the description; null when the row is not a user
	 * message or its description is unresolved. */
	readonly preview: string | null;
	readonly previewResolved: boolean;
	/** The label in effect for this user message, from label descriptions. */
	readonly label: string | null;
	readonly labelResolved: boolean;
}

export interface HistoryProjection {
	readonly rows: readonly HistoryRow[];
	/** Label-entry ids with an unresolved description: the label map may be
	 * incomplete, so no row may claim a label is absent. */
	readonly unresolvedLabels: readonly string[];
	/** How many label descriptions were applied. */
	readonly resolvedLabels: number;
}

/**
 * History rows from the index plus descriptions only: opening history never
 * fetches a body. Previews follow the existing first-line/80-character rule,
 * which the description already applies.
 */
export function historyRows(session: IndexedSession): HistoryProjection {
	const labelEntries = session.index.filter((reference) => reference.kind === "label");
	const unresolvedLabels: string[] = [];
	let resolvedLabels = 0;
	// Chronological last-write-wins, matching pi's label semantics. Sealed
	// entries order by `ord`; pending ones keep index order after them.
	const ordered = [...labelEntries].sort((a, b) => {
		const aOrd = a.state === "sealed" ? a.ord : Number.POSITIVE_INFINITY;
		const bOrd = b.state === "sealed" ? b.ord : Number.POSITIVE_INFINITY;
		return aOrd - bOrd;
	});
	const labels = new Map<string, string | null>();
	for (const reference of ordered) {
		const availability = session.descriptions.get(reference.id);
		if (availability === undefined || availability.state !== "available") {
			unresolvedLabels.push(reference.id);
			continue;
		}
		const target = labelTargetOf(availability, reference);
		labels.set(target.targetId, target.label);
		resolvedLabels++;
	}
	const labelsResolved = unresolvedLabels.length === 0;

	const rows: HistoryRow[] = [];
	for (const reference of session.index) {
		if (reference.kind !== "message" || reference.role !== "user") continue;
		const availability = session.descriptions.get(reference.id);
		const resolved = availability !== undefined && descriptionFits(availability, reference);
		const description = resolved && availability.state === "available" ? availability.description : null;
		const hasLabel = labels.has(reference.id);
		rows.push({
			id: reference.id,
			role: reference.role,
			parentId: reference.parentId,
			timestamp: reference.timestamp,
			ord: reference.state === "sealed" ? reference.ord : null,
			preview: description?.preview ?? null,
			previewResolved: resolved,
			// An unresolved label set means "unknown", not "no label".
			label: hasLabel ? (labels.get(reference.id) ?? null) : null,
			labelResolved: labelsResolved,
		});
	}
	return { rows, unresolvedLabels, resolvedLabels };
}

function labelTargetOf(
	availability: Extract<DescriptionAvailability, { state: "available" }>,
	reference: EntryReference,
): { targetId: string; label: string | null } {
	// The target id lives in the decoded fields; the convenience `label` fact is
	// the value. Prefer the fields so the row does not depend on which
	// convenience fields a kind populates.
	const fields = availability.description.fields;
	if (fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
		const record = fields as Record<string, JsonValue>;
		const targetId = record.targetId;
		if (typeof targetId === "string") {
			const label = record.label;
			return { targetId, label: typeof label === "string" ? label : null };
		}
	}
	return { targetId: reference.id, label: availability.description.label ?? null };
}

// ---------------------------------------------------------------------------
// Recovery — shape rules over description facts, never over bodies
// ---------------------------------------------------------------------------

export interface RecoveryProjection {
	/** `ready` with `info: null` means the tail is not recoverable; `streaming`
	 * means a turn is in flight, where recovery does not apply (ADR 16). */
	readonly state: "loading" | "failed" | "streaming" | "ready";
	readonly missing: readonly string[];
	readonly info: RecoverableTurnInfo | null;
}

/**
 * Derive the recovery projection from the index and descriptions. A withheld
 * description yields `loading`/`failed` — never a healthy result or a silent
 * "not recoverable".
 */
export function projectRecovery(
	session: IndexedSession,
	options: { leafId: string | null; isStreaming: boolean },
): RecoveryProjection {
	if (options.isStreaming) return { state: "streaming", missing: [], info: null };
	const reference = options.leafId;
	const readiness = projectionReadiness("recovery", session, { leafId: reference });
	if (readiness.state !== "ready") return { state: readiness.state, missing: readiness.missing, info: null };
	const path = tailRun(session, reference).map((entry) => factsOf(session, entry));
	return { state: "ready", missing: [], info: recoverableTurnFromFacts(path) };
}

/** Description facts for one reference. Only the shape fields recovery reads. */
export function factsOf(session: IndexedSession, reference: EntryReference): RecoverableFacts {
	const availability = session.descriptions.get(reference.id);
	const description =
		availability !== undefined && availability.state === "available" ? availability.description : undefined;
	const toolCallIds = description?.toolCalls?.map((call) => call.id);
	return {
		id: reference.id,
		parentId: reference.parentId,
		kind: reference.kind,
		role: reference.role,
		producedWork: description?.hasText === true || (toolCallIds?.length ?? 0) > 0,
		stopReason: description?.stopReason ?? null,
		toolCallIds: toolCallIds !== undefined && toolCallIds.length > 0 ? toolCallIds : undefined,
		toolCallId: description?.toolResult?.toolCallId,
		isError: description?.toolResult?.isError,
	};
}

// ---------------------------------------------------------------------------
// Decode — read-only Document for the existing pure ViewModel
// ---------------------------------------------------------------------------

export interface DecodedEntry {
	readonly entry: Entry;
	/** Payload keys the entry's complete representation needs but that were not
	 * supplied. The entry is decoded for completeness accounting, not rendering:
	 * a caller must not render it while this is nonempty. */
	readonly missingPayloads: readonly PayloadKey[];
}

/** A typed shell for one block slot whose payload has not been pulled: the
 * block exists (the description's layout says so) but its body fields are
 * null — the field-level lazy convention the ViewModel and the render layer
 * consume (`ThinkActionView`'s pull-pending state, nullable `arguments`). A
 * `null` array element would crash every content consumer and starve the
 * render-driven demand that loads the body. Tool-call identity comes from the
 * description's linkage, which lists the entry's calls in block order.
 * Returns null when the description cannot support the shell (a toolCall slot
 * without linkage): the caller rejects the entry. */
function blockShell(
	slot: BlockLayout,
	linkage: readonly ToolCallLinkage[] | undefined,
	callIndex: number,
): Content | null {
	switch (slot.type) {
		case "text":
			return { type: "text", text: null };
		case "thinking":
			return { type: "thinking", thinking: null };
		case "image":
			return { type: "image", data: null, mimeType: null };
		case "toolCall": {
			const link = linkage?.[callIndex];
			if (link === undefined) return null;
			return { type: "toolCall", id: link.id, name: link.name, arguments: null };
		}
	}
}

/** A missing-payload content array: every layout slot decodes — loaded slots
 * to their blocks, unfetched slots to typed shells — so positions stay stable
 * and block-type-driven rendering and demand work before bodies arrive.
 * Returns null when the description cannot support a slot's shell. */
function decodeContent(
	description: EntryDescription,
	take: (key: PayloadKey) => JsonValue | undefined,
): Content[] | null {
	const content: Content[] = [];
	let callIndex = 0;
	for (const slot of description.layout) {
		const value = take(slot.key);
		if (value !== undefined) {
			content.push(value as unknown as Content);
		} else {
			const shell = blockShell(slot, description.toolCalls, callIndex);
			if (shell === null) return null;
			content.push(shell);
		}
		if (slot.type === "toolCall") callIndex++;
	}
	return content;
}

/**
 * Rebuild one entry from its reference, description, and payload bodies. The
 * description's `fields` are the non-body authority; the bodies are overlaid
 * per layout key. Nothing is fabricated: an absent payload is reported and
 * its block decodes as a typed shell whose body fields are null.
 */
export function decodeEntry(
	reference: EntryReference,
	availability: Extract<DescriptionAvailability, { state: "available" }>,
	payloads: ReadonlyMap<PayloadKey, JsonValue> = new Map(),
): DecodedEntry | null {
	const description = availability.description;
	if (!descriptionFits(availability, reference)) return null;
	const fields = (description.fields ?? {}) as Record<string, JsonValue>;
	const missingPayloads: PayloadKey[] = [];
	const take = (key: PayloadKey): JsonValue | undefined => {
		const value = payloads.get(key);
		if (value === undefined) missingPayloads.push(key);
		return value;
	};
	const base: Record<string, JsonValue> = {
		id: reference.id,
		parentId: reference.parentId,
		timestamp: reference.timestamp ?? "",
	};
	if (reference.state === "sealed") base.ord = reference.ord;

	if (reference.kind === "message") {
		const content = decodeContent(description, take);
		if (content === null) return null;
		const entry: Record<string, JsonValue> = {
			...fields,
			...base,
			kind: "message",
			role: description.role ?? "user",
			content: content as unknown as JsonValue,
		};
		if (description.role === "system") entry.sections = take(SYSTEM_SECTIONS_PAYLOAD_KEY) ?? null;
		return { entry: entry as unknown as Entry, missingPayloads };
	}
	if (reference.kind === "tool_result") {
		const entry: Record<string, JsonValue> = {
			...fields,
			...base,
			kind: "tool_result",
			content: take(TOOL_RESULT_CONTENT_PAYLOAD_KEY) ?? null,
			details: take(TOOL_RESULT_DETAILS_PAYLOAD_KEY) ?? null,
		};
		return { entry: entry as unknown as Entry, missingPayloads };
	}
	if (reference.kind === "custom_message") {
		const decoded = decodeContent(description, take);
		if (decoded === null) return null;
		const entry: Record<string, JsonValue> = {
			...fields,
			...base,
			kind: "custom_message",
			content: description.layout.length === 0 ? null : (decoded as unknown as JsonValue),
		};
		return { entry: entry as unknown as Entry, missingPayloads };
	}
	return {
		entry: { ...fields, ...base, kind: reference.kind } as unknown as Entry,
		missingPayloads,
	};
}

export interface SessionViewInput {
	readonly metadata: SessionMetadata;
	readonly index: readonly EntryReference[];
	readonly descriptions: ReadonlyMap<string, DescriptionAvailability>;
	/** Resolved payload values, keyed `${entryId}\u0000${key}`. */
	readonly payloads?: ReadonlyMap<string, PayloadResult>;
	/** Which projection gates readiness. Default `transcript`. */
	readonly kind?: ProjectionKind;
	/** Override the rendered leaf (a read-only peek). Defaults to metadata. */
	readonly leafId?: string | null;
	/** Decode with null bodies for demanded-but-unfetched payloads (the lazy
	 * convention the existing ViewModel renders from: blocks are always
	 * present as typed shells whose body fields — text, thinking, image data,
	 * tool-call arguments — are null) instead of withholding the Document. The
	 * missing slots are reported either way, so the caller still drives their
	 * demand. Default false: a caller that needs complete bodies gets a null
	 * Document until they arrive. */
	readonly allowMissingPayloads?: boolean;
}

export interface SessionView {
	/** Null until the projection's required descriptions are usable — and,
	 * unless `allowMissingPayloads`, until every required body is loaded: never
	 * a Document with fabricated bodies. */
	readonly document: Document | null;
	readonly readiness: ProjectionReadiness;
	/** `${entryId}\u0000${key}` for bodies the transcript still needs. */
	readonly missingPayloads: readonly string[];
}

export function payloadSlotPlaceholder(): void {}

/**
 * Decode the read-only Document the existing pure ViewModel consumes. The
 * result is derived data: it is never written back, and it excludes entries
 * whose descriptions are unresolved rather than inventing them.
 */
export function buildSessionDocument(input: SessionViewInput): SessionView {
	const kind = input.kind ?? "transcript";
	const session: IndexedSession = { index: input.index, descriptions: input.descriptions };
	const leafId = input.leafId !== undefined ? input.leafId : input.metadata.leafId;
	const readiness = projectionReadiness(kind, session, { leafId });
	const missingPayloads: string[] = [];
	if (readiness.state !== "ready") return { document: null, readiness, missingPayloads };

	const entries: Record<string, Entry> = {};
	for (const reference of input.index) {
		const availability = input.descriptions.get(reference.id);
		if (availability === undefined || availability.state !== "available") continue;
		const payloads = new Map<PayloadKey, JsonValue>();
		for (const key of requiredPayloadKeys(availability.description)) {
			const result = input.payloads?.get(payloadSlot(reference.id, key));
			if (result === undefined) {
				missingPayloads.push(payloadSlot(reference.id, key));
				continue;
			}
			if (result.state === "available") payloads.set(key, result.value);
			else if (result.state !== "removed") missingPayloads.push(payloadSlot(reference.id, key));
		}
		const decoded = decodeEntry(reference, availability, payloads);
		if (decoded) entries[reference.id] = decoded.entry;
	}
	if (missingPayloads.length > 0 && input.allowMissingPayloads !== true) {
		return {
			document: null,
			readiness: { ...readiness, state: "loading", missing: readiness.missing },
			missingPayloads,
		};
	}
	return { document: { status: statusOf(input.metadata), entries }, readiness, missingPayloads };
}

/** The Document status from persistence metadata. */
export function statusOf(metadata: SessionMetadata): Status {
	return {
		leafId: metadata.leafId,
		name: metadata.name,
		model: metadata.model,
		thinkingLevel: metadata.thinkingLevel,
		isStreaming: metadata.isStreaming,
		isCompacting: metadata.isCompacting,
		stats: metadata.stats,
		contextUsage: metadata.contextUsage,
		pendingSteer: [...metadata.pendingSteer],
		recoverableTurn: metadata.recoverableTurn,
		...(metadata.inFlightTools !== undefined ? { inFlightTools: { ...metadata.inFlightTools } } : {}),
	};
}

/** Payload keys and slot keys are core concepts; re-exported for projection
 * callers building demand from a description. */
export { contentPayloadKey, payloadSlot, requiredPayloadKeys };
