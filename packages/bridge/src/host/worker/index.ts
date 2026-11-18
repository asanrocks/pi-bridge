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
// Private here: the capability modules `worker-local.ts` composes (environment,
// target commands, Session creation and lifecycle, agent coordination, the
// controlled-agent adapter), the Activation registry, and the observation
// table. Their unit tests are their doors; a caller imports this file, never a
// capability module. `scripts/check-bridge-boundaries.mjs` holds the exact list
// of modules this entry may wrap, so adding one to the barrel is a deliberate
// table change rather than an accidental public surface.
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
	WorkerLifecycle,
	WorkerObservation,
	WorkerObservationFrame,
	WorkerObservationSink,
	WorkerObservations,
	WorkerPulledValue,
	WorkerQueries,
	WorkerRegistration,
	WorkerRepository,
	WorkerService,
	WorkerSessionCommands,
	WorkerSettings,
} from "./contract.ts";
export type { DaemonSocket, DaemonSocketOptions } from "./daemon-socket.ts";
export {
	defaultDaemonSocketPath,
	probeDaemonSocket,
	removeStaleSocket,
	startDaemonSocket,
	webBaseUrlFromEndpoint,
	windowsPipeName,
} from "./daemon-socket.ts";
export type { DiscoverySteps, ProbeResult, StartupRole } from "./discovery.ts";
export { isSocketTaken, resolveStartupRole } from "./discovery.ts";
export type { ConnectWorkerOptions, RemoteWorker, WorkerHello } from "./worker-client.ts";
export { connectWorker } from "./worker-client.ts";
export type { WorkerHost, WorkerHostMode, WorkerHostOptions } from "./worker-host.ts";
export { adoptWorkerHost, createWorkerHost } from "./worker-host.ts";
export type { LocalRuntimeFactory, LocalWorker, LocalWorkerOptions } from "./worker-local.ts";
export { createLocalWorker, startLocalWorker } from "./worker-local.ts";
export type {
	WorkerClientOptions,
	WorkerClientProcess,
	WorkerProcess,
	WorkerProcessOptions,
} from "./worker-process.ts";
export { runWorkerClient, runWorkerProcess } from "./worker-process.ts";
export type { WorkerFrame, WorkerPush, WorkerReply, WorkerRequest } from "./worker-protocol.ts";
export { WORKER_REJECTED_CLOSE_CODE } from "./worker-protocol.ts";
export type { WorkerSocketServerOptions } from "./worker-server.ts";
export { createWorkerSocketServer, serveWorkerConnection } from "./worker-server.ts";
