// The shared Session command vocabulary (ADR 26). These pins are the reason the
// specification exists: one verb set, one argument order, and every placement's
// surface derived from it. Most of the file is type-level — a broken derivation
// is a compile error in the root project, which type-checks this file.

import { describe, expect, expectTypeOf, it } from "vitest";
import type {
	CompactOutcome,
	RecoverAction,
	RpcVerb,
	SessionCommandArgs,
	SessionCommandName,
	SessionCommandSurface,
	TargetedSessionCommands,
} from "../../src/core/index.ts";
import type { RuntimeCommands } from "../../src/host/session-runtime/index.ts";
import type { CompletionTimedCommands, Manager } from "./runtime-stub.ts";

// A verb the specification has but the wire does not (or the reverse) must fail
// to compile: with no drift each of these is `{}`, and with drift it demands a
// property of type `never` that nothing can supply.
type MissingFromWire = Exclude<SessionCommandName, RpcVerb>;
type MissingFromSpec =
	| "prompt"
	| "abort"
	| "discardSteer"
	| "compact"
	| "renameSession"
	| "setLabel"
	| "navigate"
	| "recoverTurn";
type VerbsTheSpecOmits = Exclude<MissingFromSpec, SessionCommandName>;

const noMissingWireEntry: Record<MissingFromWire, never> = {};
const noMissingVerb: Record<VerbsTheSpecOmits, never> = {};

// Compile-only probes: declared, never called.
function callPins(surface: SessionCommandSurface): void {
	// Compiles: only the text is required, and a bare navigate/compact is legal.
	void surface.prompt("hello");
	void surface.prompt("hello", undefined, { provider: "p", modelId: "m" });
	void surface.navigate(null);
	void surface.compact();
	void surface.compact("focus");

	// @ts-expect-error the prompt's text is required
	void surface.prompt();
	// @ts-expect-error a label needs both its entry and its text
	void surface.setLabel("entry-1");
}

// Compile-only probes: declared, never called.
function handlerPins(complete: SessionCommandSurface): void {
	// @ts-expect-error a handler whose key is not a declared verb is excess
	const withExtra: SessionCommandSurface = { ...complete, notAVerb: async () => undefined };
	void withExtra;

	// @ts-expect-error a surface missing a declared verb does not satisfy it
	const withMissing: SessionCommandSurface = { prompt: complete.prompt };
	void withMissing;
}

describe("the Session command specification", () => {
	it("declares exactly the verbs the wire protocol carries", () => {
		expect(noMissingWireEntry).toEqual({});
		expect(noMissingVerb).toEqual({});
		expectTypeOf<SessionCommandName>().toEqualTypeOf<MissingFromSpec>();
	});

	it("keeps the optional carries optional and the required ones required", () => {
		expect([callPins, handlerPins]).toHaveLength(2);
	});

	it("types each verb's result from the specification", () => {
		expectTypeOf<Awaited<ReturnType<SessionCommandSurface["compact"]>>>().toEqualTypeOf<CompactOutcome>();
		expectTypeOf<Awaited<ReturnType<SessionCommandSurface["recoverTurn"]>>>().toEqualTypeOf<RecoverAction>();
		expectTypeOf<SessionCommandArgs<"navigate">>().toEqualTypeOf<[entryId: string | null]>();
	});

	it("makes an extra or missing handler a compile error at the boundary", () => {
		const complete: SessionCommandSurface = {
			prompt: async () => undefined,
			abort: async () => undefined,
			discardSteer: async () => undefined,
			compact: async () => ({ tokensBefore: 0 }),
			renameSession: async () => undefined,
			setLabel: async () => undefined,
			navigate: async () => undefined,
			recoverTurn: async () => "retry",
		};
		expect(Object.keys(complete)).toHaveLength(8);
		handlerPins(complete);
	});

	it("carries the target first in the Worker's shape", () => {
		expectTypeOf<Parameters<TargetedSessionCommands<string>["abort"]>>().toEqualTypeOf<[target: string]>();
		expectTypeOf<Parameters<TargetedSessionCommands<string>["setLabel"]>>().toEqualTypeOf<
			[target: string, entryId: string, label: string]
		>();
	});

	it("keeps every surface's argument tuples identical to the specification", () => {
		// The runtime's surface and the pi-facing Manager each declare the verbs
		// themselves (their docs carry different promise timing), so their shape is
		// pinned here: a tuple that drifts on either side fails to compile.
		expectTypeOf<Pick<RuntimeCommands, SessionCommandName>>().toEqualTypeOf<SessionCommandSurface>();
		expectTypeOf<Pick<Manager, SessionCommandName>>().toEqualTypeOf<CompletionTimedCommands>();
		// Completion timing is a promise's meaning, not a different signature.
		expectTypeOf<CompletionTimedCommands>().toEqualTypeOf<SessionCommandSurface>();
	});
});
