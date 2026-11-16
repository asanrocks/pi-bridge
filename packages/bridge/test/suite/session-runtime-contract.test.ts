// The Session runtime contract — what callers may do, and what they cannot.
//
// The type assertions are the API check: a runtime handle exposes commands,
// observations, metadata, and lifecycle, never the pi runtime or the canonical
// Document, and a command surface has no generic "run this against the
// runtime" callback. The behavioral half pins the builder as the one creation
// path: binding is once-only, commands are refused after close, and a builder
// that never bound is discarded exactly once.

import { describe, expect, it } from "vitest";
import type { Document } from "../../src/core/index.ts";
import { builderForManager } from "../../src/host/session-runtime/create.ts";
import type { RuntimeCommands, SessionRuntime, SessionRuntimeBuilder } from "../../src/host/session-runtime/index.ts";
import type { Manager } from "../../src/host/session-runtime/manager.ts";

const REF = { projectId: "p", sessionId: "s1", stem: "stem" };
const AUTHORIZATION = { incarnation: "inc", generation: 1 };

function stubManager(): Manager & { disposeCount(): number } {
	const document = {
		status: { isStreaming: false, isCompacting: false },
		entries: {},
	} as unknown as Document;
	let disposed = 0;
	const manager = {
		document,
		liveSessionId: "s1",
		cwd: "/proj",
		sessionFile: "/proj/s1.jsonl",
		createdAt: "2026-01-01T00:00:00Z",
		onPatch: () => () => {},
		addConnection: () => {},
		removeConnection: () => {},
		onSettled: () => () => {},
		onCompacted: () => () => {},
		onInput: () => () => {},
		inputSequence: () => 0,
		activity: () => ({ phase: "idle" as const, tool: null, recoverable: false }),
		onActivityChange: () => () => {},
		promptAdmitted: async () => {},
		abort: async () => {},
		discardSteer: async () => {},
		compact: async () => ({ tokensBefore: 0 }),
		renameSession: async () => {},
		setLabel: async () => {},
		navigate: async () => {},
		recoverTurn: async () => "retry" as const,
		setModel: async () => {},
		setThinkingLevel: async () => {},
		sendContextMessage: async () => {},
		startWithContextMessage: async () => {},
		dispose: async () => {
			disposed += 1;
		},
	} as unknown as Manager;
	return Object.assign(manager, { disposeCount: () => disposed });
}

function bind(builder: SessionRuntimeBuilder): SessionRuntime {
	return builder.bind(REF, AUTHORIZATION);
}

describe("session runtime contract", () => {
	it("hides the implementation from callers", () => {
		const check = (runtime: SessionRuntime, commands: RuntimeCommands) => {
			// @ts-expect-error the canonical Document is not part of the contract
			void runtime.document;
			// @ts-expect-error the pi runtime is not part of the contract
			void runtime.liveSessionId;
			// @ts-expect-error no generic runtime callback on the public command surface
			void commands.command(() => Promise.resolve());
			// @ts-expect-error no generic runtime mutation on the public command surface
			void commands.mutate(() => Promise.resolve());
		};
		expect(typeof check).toBe("function");
	});
});

describe("session runtime builder", () => {
	it("reports the identity the addressing layer needs before binding", () => {
		const builder = builderForManager(stubManager());
		expect(builder.sessionId).toBe("s1");
		expect(builder.sessionFile).toBe("/proj/s1.jsonl");
		expect(builder.cwd).toBe("/proj");
	});

	it("binds once and refuses a second registration", () => {
		const builder = builderForManager(stubManager());
		const runtime = bind(builder);
		expect(runtime.ref).toEqual(REF);
		expect(runtime.phase).toBe("live");
		expect(() => bind(builder)).toThrow("already bound");
	});

	it("refuses commands once the runtime closed", async () => {
		const runtime = bind(builderForManager(stubManager()));
		const commands = runtime.commands();
		await commands.renameSession("renamed");
		await runtime.close();
		await expect(commands.renameSession("late")).rejects.toThrow("session is closed");
		expect(runtime.phase).toBe("closed");
	});

	it("discards a runtime that never bound, exactly once", async () => {
		const manager = stubManager();
		const builder = builderForManager(manager);
		await builder.discard();
		expect(manager.disposeCount()).toBe(1);
	});
});
