// ============================================================================
// Document component — the public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/core/document/`. The component owns the canonical Document,
// its Entry and Patch model, the JSON-Pointer path grammar, and every pure
// transformation over them. It is browser-safe and self-contained: no wire
// envelope, cache adapter, transport, or pi runtime type is reachable from
// here.
// ============================================================================

export type {
	AddOp,
	AppendOp,
	BashExecutionEntry,
	BashExecutionEntryBody,
	BranchSummaryEntry,
	BranchSummaryEntryBody,
	CompactionEntry,
	CompactionEntryBody,
	Content,
	ContextUsage,
	CustomEntry,
	CustomEntryBody,
	CustomMessageEntry,
	CustomMessageEntryBody,
	Document,
	Entry,
	EntryBase,
	EntryBody,
	EntryLifecycle,
	ImageContent,
	InternalEntry,
	InternalEntryBody,
	JsonValue,
	LabelEntry,
	LabelEntryBody,
	LiveEntry,
	LiveEntryLifecycle,
	MessageEntry,
	MessageEntryBody,
	ModelChangeEntry,
	ModelChangeEntryBody,
	ModelRef,
	MoveOp,
	Patch,
	PatchOp,
	PersistedEntry,
	PersistedEntryLifecycle,
	RecoverableTurnKind,
	RemoveOp,
	ReplaceOp,
	SessionInfoEntry,
	SessionInfoEntryBody,
	Stats,
	Status,
	TextContent,
	ThinkingContent,
	ThinkingLevelChangeEntry,
	ThinkingLevelChangeEntryBody,
	ToolCallBlock,
	ToolResultEntry,
	ToolResultEntryBody,
	UnknownEntry,
	UnknownEntryBody,
	Usage,
} from "./contract.ts";
export {
	__enableInvariantChecks,
	applyPatch,
	computeObjectDiff,
	deriveSessionName,
	deriveStatsForEntries,
	deriveStatus,
	filterPatchForSocket,
	getAtPath,
	setAtPath,
	snapshotForWire,
	stripLazyFields,
} from "./document.ts";
export {
	entryIdOf,
	entryPath,
	isContentBlockPath,
	isLazyFieldPath,
	isStatusPath,
	isSubscribedPath,
	LAZY_FIELD_PATTERNS,
	resolveFieldPath,
	STATUS_PATH,
	splitPath,
} from "./document-path.ts";
export { isEntrySealed } from "./entry.ts";
export { applyStatus, entryAddOp, entryRemoveOp, statusOp, statusReplaceAll } from "./writes.ts";
