// The Session command vocabulary (ADR 26): one declaration of each verb's
// arguments and awaited result, from which every placement's surface is
// derived.
//
// The same eight verbs appear in four places — the runtime's surface, the
// Worker's target-addressed contract, the wire client's methods, and the
// browser's attachment-bound commands. Only the *shape* is shared: a placement
// decides whether it takes a target, whether it answers with the runtime's
// result or a wire reply, and what it does on failure. Those differences stay
// with the placement; the verb set, the argument order, and the result type are
// stated once here, so a new verb is a compile error at every boundary that
// owes it instead of a remembered edit in four files.
//
// Argument *types* are indexed from the wire request payloads rather than
// restated, so a changed payload field propagates; the tuple order is the one
// thing this file owns.

import type {
	CompactRequest,
	NavigateRequest,
	PromptRequest,
	RenameSessionRequest,
	RpcPayloadFor,
	SetLabelRequest,
} from "./protocol/contract.ts";

/** pi's token estimates for the summary a `compact` appended. */
export interface CompactOutcome {
	tokensBefore: number;
	estimatedTokensAfter?: number;
}

/** Which repair `recoverTurn` ran (ADR 16 terminology). */
export type RecoverAction = "retry" | "continue";

/** A verb that answers with no value. Aliased so the declaration form `void`
 * appears in exactly one place, where it belongs: `Promise<NoResult>` is
 * `Promise<void>`, so a handler may return a bare `return`. */
// biome-ignore lint/suspicious/noConfusingVoidType: a verb with no result declares void
export type NoResult = void;

/** One Session command: the arguments a caller passes and the value it awaits.
 *
 * The eight verbs are exactly the commands a Connection may issue against its
 * attachment. Reads that belong to an observation (`pull`) and verbs that no
 * client sends (`setModel`, `setThinkingLevel`, the context-message pair) are
 * not here: they have no cross-placement agreement to keep. */
export interface SessionCommandSpec {
	/** Send a user message. The optional carries are the send's model
	 * selection (the stateless client API), applied before the turn and
	 * recorded on the path. */
	prompt: {
		args: [
			text: PromptRequest["text"],
			images?: PromptRequest["images"],
			model?: PromptRequest["model"],
			thinkingLevel?: PromptRequest["thinkingLevel"],
		];
		result: NoResult;
	};
	/** Stop the running turn. */
	abort: { args: []; result: NoResult };
	/** Clear every pending steer and follow-up message. */
	discardSteer: { args: []; result: NoResult };
	/** Compact the context now; reports pi's token estimates. A serialized
	 * mutation: it refuses while a turn streams, because pi's manual
	 * compaction aborts the run first. */
	compact: { args: [customInstructions?: CompactRequest["customInstructions"]]; result: CompactOutcome };
	/** Rename the Session. A serialized mutation. */
	renameSession: { args: [name: RenameSessionRequest["name"]]; result: NoResult };
	/** Set or clear one entry's user label (a metadata-only append). An empty
	 * string clears. A serialized mutation. */
	setLabel: { args: [entryId: SetLabelRequest["entryId"], label: SetLabelRequest["label"]]; result: NoResult };
	/** Move the Session's leaf to an entry, or to the root with null. A
	 * serialized mutation. */
	navigate: { args: [entryId: NavigateRequest["entryId"]]; result: NoResult };
	/** Recover the broken tail turn; reports which repair ran. */
	recoverTurn: { args: []; result: RecoverAction };
}

/** The verbs, as a union of their names. */
export type SessionCommandName = keyof SessionCommandSpec;

/** One verb's argument tuple. */
export type SessionCommandArgs<K extends SessionCommandName> = SessionCommandSpec[K]["args"];

/** One verb's payload, as the browser socket declares it, minus the
 * discriminant.
 *
 * A second socket that carries the same command re-encodes exactly these fields,
 * so it derives its payload from here instead of restating them: a field added
 * to the browser's request reaches the other frame automatically, and the
 * conformance check that holds each frame's field set to this one refuses to
 * compile until the second socket's schema admits it too. `RpcPayloadFor` needs
 * `K` to be a browser verb, so this declaration also holds `SessionCommandName`
 * inside `RpcVerb` without a separate assertion. */
export type SessionCommandPayload<K extends SessionCommandName> = Omit<RpcPayloadFor<K>, "verb">;

/** One verb's awaited value. */
export type SessionCommandResult<K extends SessionCommandName> = SessionCommandSpec[K]["result"];

/** The verbs as an unbound surface: what any owner of a runtime offers, and the
 * shape the runtime's own command interface extends. */
export type SessionCommandSurface = {
	[K in SessionCommandName]: (...args: SessionCommandArgs<K>) => Promise<SessionCommandResult<K>>;
};

/** The verbs addressed to a target: the tagged shape the Worker's contract and
 * a remote link both use, so a caller cannot issue a verb without naming the
 * Activation it was composed for. */
export type TargetedSessionCommands<TTarget> = {
	[K in SessionCommandName]: (target: TTarget, ...args: SessionCommandArgs<K>) => Promise<SessionCommandResult<K>>;
};
