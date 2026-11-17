// ============================================================================
// Session runtime creation — the one way a Session runtime comes into being.
//
// Creation builds the pi runtime and the Manager, then returns a builder the
// addressing layer binds. The split is the ownership rule: the runtime decides
// how execution starts and stops, while the address, its reservation, and the
// registration identity stay with the Worker (see `activation-registry.ts`).
// The pi runtime never escapes this module: callers receive a runtime handle
// whose commands, observations, and lifecycle are the contract's.
// ============================================================================

import type { SessionRef } from "../../core/index.ts";
import type { AgentToolProvider } from "../agent-control/contract.ts";
import { createSessionActor, type SessionActor } from "./actor.ts";
import type {
	ActivationAuthorization,
	SessionRuntime,
	SessionRuntimeBuilder,
	SessionRuntimeHooks,
} from "./contract.ts";
import { type CreateManagerOptions, createManager, type Manager } from "./manager.ts";

/** The services and seams one runtime is built with. `agentTools` is the tool
 * provider alone: the runtime resolves its own address at call time, so a
 * caller cannot hand it a stale one, and it sees no part of the agent tree. */
export type SessionRuntimeOptions = Omit<CreateManagerOptions, "agentTools"> & {
	readonly agentTools?: AgentToolProvider;
};

export async function createSessionRuntime(options: SessionRuntimeOptions): Promise<SessionRuntimeBuilder> {
	const { agentTools, ...managerOptions } = options;
	/** The registration this runtime serves. Resolved by the owner before
	 * binding; tool calls read it at call time. */
	let boundRef: SessionRef | null = null;

	const manager = await createManager({
		...managerOptions,
		...(agentTools === undefined
			? {}
			: {
					agentTools: {
						provider: agentTools,
						parent: (): SessionRef => {
							if (boundRef === null) throw new Error("Session is not bound yet");
							return boundRef;
						},
					},
				}),
	});
	return builderForManager(manager, (ref) => {
		boundRef = ref;
	});
}

/** Wrap an already-built Manager as the contract's builder. Internal: the
 * component's own factory uses it, and the runtime stub in the test suite
 * supplies a Manager to exercise the same binding path. */
export function builderForManager(manager: Manager, onBind?: (ref: SessionRef) => void): SessionRuntimeBuilder {
	let runtime: SessionRuntime | null = null;
	return {
		// Read on first use: a fresh session's id is allocated by the Manager.
		get sessionId() {
			return manager.liveSessionId;
		},
		get sessionFile() {
			return manager.sessionFile;
		},
		cwd: manager.cwd,
		createdAt: manager.createdAt,
		/** Pre-session choices are the owner's decision, applied by the runtime
		 * before any turn is admitted. */
		async applySelection(selection): Promise<void> {
			if (selection.model !== undefined) {
				await manager.setModel(selection.model.provider, selection.model.modelId);
			}
			if (selection.thinkingLevel !== undefined) {
				await manager.setThinkingLevel(selection.thinkingLevel);
			}
		},
		bind(ref: SessionRef, authorization: ActivationAuthorization, hooks?: SessionRuntimeHooks): SessionRuntime {
			if (runtime !== null) throw new Error("Session runtime is already bound");
			onBind?.(ref);
			const actor = createSessionActor({ manager, ref, authorization, ...hooks });
			runtime = composeRuntime(manager, actor);
			return runtime;
		},
		async discard(): Promise<void> {
			if (runtime !== null) {
				await runtime.close();
				return;
			}
			await manager.dispose();
		},
	};
}

/** Present one actor-owned Manager as the contract's runtime handle. The
 * Manager is the execution engine; the actor is the lifetime boundary; this
 * handle is the only combination callers see. */
export function composeRuntime(manager: Manager, actor: SessionActor): SessionRuntime {
	return {
		ref: actor.ref,
		get sessionId() {
			return manager.liveSessionId;
		},
		get sessionFile() {
			return manager.sessionFile;
		},
		cwd: manager.cwd,
		createdAt: manager.createdAt,
		get phase() {
			return actor.phase;
		},
		metadata: () => actor.metadata(),
		activity: () => actor.activity(),
		commands: () => actor.admission(),
		capability: () => actor.capability(),
		armIdle: () => actor.armIdle(),
		onSettled: (listener) => manager.onSettled(listener),
		onCompacted: (listener) => manager.onCompacted(listener),
		onInput: (listener) => manager.onInput(listener),
		inputSequence: () => manager.inputSequence(),
		close: () => actor.close(),
	};
}
