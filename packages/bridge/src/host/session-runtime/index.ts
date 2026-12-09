// ============================================================================
// Session runtime — the component's public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/host/session-runtime/`. `manager.ts` and `actor.ts` are
// implementation details; the boundary check enforces the rule.
// ============================================================================

export { DEFAULT_IDLE_GC_MS, DEFAULT_UNFLUSHED_IDLE_GC_MS } from "./actor.ts";
export type {
	ActivationAuthorization,
	ContextAdmission,
	ContextMail,
	FieldValue,
	RuntimeCapability,
	RuntimeCommands,
	RuntimeObservation,
	SessionActivity,
	SessionLifecyclePhase,
	SessionMetadata,
	SessionObserver,
	SessionPhase,
	SessionRuntime,
	SessionRuntimeBuilder,
	SessionRuntimeHooks,
	Settlement,
} from "./contract.ts";
export type { SessionRuntimeOptions } from "./create.ts";
export { createSessionRuntime } from "./create.ts";
