// ============================================================================
// host — the Node-only side of pi-bridge, as one entry.
//
// This is the package's host entry (`src/index.ts` stays browser-safe). It
// re-exports the declared components through their doors and the flat host
// modules the daemon composes: Projects, the repository read surface, settings,
// the storage lock, the process title, and the daemon-global credential
// services. See `architecture.md` §3 for the ownership split.
// ============================================================================

export type {
	AgentControl,
	AgentControlDeps,
	AgentFragment,
	AgentResumeContext,
	AgentSpawnContext,
	AgentStatus,
	AgentTaskAdmission,
	AgentToolProvider,
	ControlledAgent,
	ForkTurns,
	SpawnAgentRequest,
} from "./agent-control/index.ts";
export { createAgentControl } from "./agent-control/index.ts";
export type { DaemonOptions } from "./daemon.ts";
export { Daemon } from "./daemon.ts";
export type {
	ListingChange,
	ListingLiveSession,
	ListingLiveSource,
	ListingPublication,
	ListingsOptions,
	SessionListings,
} from "./listings/index.ts";
export { createSessionListings } from "./listings/index.ts";
export type {
	DaemonTitleState,
	SessionActivity,
	SessionPhase,
	TitleState,
	WorkerTitleState,
} from "./process-title.ts";
export { bootstrapProcessTitle, setDaemonTitle, setWorkerTitle } from "./process-title.ts";
export type { SessionCommandSurface, SessionCommands } from "./session-commands.ts";
export { bindSessionCommands, bindWorkerCommands } from "./session-commands.ts";
export type {
	ActivationAuthorization,
	ContextAdmission,
	ContextMail,
	RuntimeCapability,
	RuntimeCommands,
	RuntimeObservation,
	SessionLifecyclePhase,
	SessionMetadata,
	SessionObserver,
	SessionRuntime,
	SessionRuntimeBuilder,
	SessionRuntimeHooks,
	SessionRuntimeOptions,
	Settlement,
} from "./session-runtime/index.ts";
export { createSessionRuntime } from "./session-runtime/index.ts";
export type { AcquireStorageLockOptions, StorageLock } from "./storage/contract.ts";
export { acquireStorageLock, storageLockPath, storageReclaimPath } from "./storage/index.ts";
export * from "./transport/index.ts";
export * from "./worker/index.ts";
