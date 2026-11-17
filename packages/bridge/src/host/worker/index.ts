// ============================================================================
// worker — everything that executes a Session, behind one seam.
//
// A Worker is the execution owner: Projects, Session storage, the Activation
// registry, pi runtimes, settings, and the model catalogue (ADR 21). Its public
// entry is the deployment seam (`createWorkerHost`, `createLocalWorker`,
// `startLocalWorker`) plus the protocol and socket helpers a Daemon or a CLI
// needs to reach one. `contract.ts` is the value-only surface the Daemon codes
// against, so the Worker runs in-process, behind a Unix socket, or as a child
// process without the Daemon branching on locality.
//
// Private here: the Activation registry and the observation table (a Worker's
// internals, exercised by their own tests), and every file above except
// `contract.ts` — a caller imports this door, never `worker-local.ts`.
// ============================================================================

export type {
	CreateSessionOptions,
	ObservationId,
	ObservedSession,
	ObserveSessionOptions,
	SessionAddress,
	SessionPage,
	SessionTarget,
	WorkerEnvironment,
	WorkerEvent,
	WorkerInfo,
	WorkerObservation,
	WorkerObservationFrame,
	WorkerObservationSink,
	WorkerPulledValue,
	WorkerRegistration,
	WorkerService,
} from "./contract.ts";
export type { DaemonSocket, DaemonSocketOptions } from "./daemon-socket.ts";
export {
	defaultDaemonSocketPath,
	openWorkerSocket,
	probeDaemonSocket,
	removeStaleSocket,
	startDaemonSocket,
	webBaseUrlFromEndpoint,
	windowsPipeName,
} from "./daemon-socket.ts";
export type { DiscoverySteps, ProbeResult, StartupRole } from "./discovery.ts";
export { isSocketTaken, resolveStartupRole } from "./discovery.ts";
export type { ConnectWorkerOptions, RemoteWorker, WorkerHello } from "./worker-client.ts";
export { connectWorker, WorkerRegistrationError } from "./worker-client.ts";
export type { WorkerHost, WorkerHostMode, WorkerHostOptions } from "./worker-host.ts";
export { adoptWorkerHost, createWorkerHost } from "./worker-host.ts";
export type { LocalRuntimeFactory, LocalWorker, LocalWorkerOptions } from "./worker-local.ts";
export { createLocalWorker, enterOfflineMode, startLocalWorker } from "./worker-local.ts";
export type {
	WorkerClientOptions,
	WorkerClientProcess,
	WorkerProcess,
	WorkerProcessOptions,
} from "./worker-process.ts";
export { runWorkerClient, runWorkerProcess } from "./worker-process.ts";
export type { WorkerFrame, WorkerPush, WorkerReply, WorkerRequest } from "./worker-protocol.ts";
export {
	parseWorkerFrame,
	WORKER_HEARTBEAT_INTERVAL_MS,
	WORKER_HEARTBEAT_TIMEOUT_MS,
	WORKER_REJECTED_CLOSE_CODE,
} from "./worker-protocol.ts";
export type { WorkerSocketServerOptions } from "./worker-server.ts";
export { createWorkerSocketServer, serveWorkerConnection } from "./worker-server.ts";
