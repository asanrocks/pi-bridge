// ============================================================================
// Runtime bootstrap — the pi half of a Session runtime, built once.
//
// Turning options into a live pi session is a fixed sequence of pi constructions
// (settings, model runtime, session manager, services, the session itself, the
// extension bind) with two bridge decisions inside it: the session directory is
// pinned to this runtime's agentDir, and the git-stamp writer enters the
// runtime's extension set. Keeping that sequence here is what lets manager.ts be
// the Document, the verbs, and the lifetime instead of a construction script.
// ============================================================================

import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import type { AgentSession, CreateAgentSessionRuntimeFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	getDefaultSessionDir,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { GIT_STAMP_CUSTOM_TYPE, type SessionRef } from "../../core/index.ts";
import type { AgentToolProvider } from "../agent-control/contract.ts";
import type { GitStampExtensionBundle } from "../git-stamps/contract.ts";

/** The runtime type pi hands back. Derived rather than named: the declaration
 * file is bundled, and a rename there must fail here. */
export type PiRuntime = Awaited<ReturnType<typeof createAgentSessionRuntime>>;

/** What a Manager is built from. Every default lives here, so one module owns
 * "where does pi state come from". */
export interface BootstrapOptions {
	readonly cwd?: string;
	readonly agentDir?: string;
	/** Resume a session from this file (host/runtime.md §Session Operations). Omit to create a
	 * fresh, initially unflushed session (`newSession`). */
	readonly sessionPath?: string;
	/** Injected model runtime. Default: ModelRuntime.create({ authPath }) */
	readonly modelRuntime?: ModelRuntime;
	/** Injected settings. Default: SettingsManager.create(cwd, agentDir) */
	readonly settingsManager?: SettingsManager;
	/** Pre-built session manager (e.g. fixture-resumed). Default: SessionManager.create(cwd) */
	readonly sessionManager?: SessionManager;
	/** Pre-selected model. Default: resolved from modelRuntime/settings */
	readonly model?: Model<string>;
	/** Custom tools to register. */
	readonly customTools?: ToolDefinition[];
	/** Collaboration tools for this Session, through the one surface the runtime
	 * is given. `parent` resolves the Session's own address; it is read at
	 * tool-call time, after registration. */
	readonly agentTools?: {
		readonly provider: AgentToolProvider;
		readonly parent: () => SessionRef;
	};
	/** The git-stamp writer, bundled or null when stamps are disabled. */
	readonly gitStamps: GitStampExtensionBundle | null;
}

/** The Session runtime's pi half: what the Manager executes against. */
export interface BootstrappedRuntime {
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly runtime: PiRuntime;
	/** Kept for the model verbs: a model selection resolves against it. */
	readonly modelRuntime: ModelRuntime;
}

export async function createPiRuntime(options: BootstrapOptions): Promise<BootstrappedRuntime> {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const modelRuntime = options.modelRuntime ?? (await ModelRuntime.create({ authPath: join(agentDir, "auth.json") }));
	// Pin the session directory to this runtime's agentDir. SessionManager.create
	// would otherwise derive it from the process-global agent dir, so a daemon
	// started with a custom agentDir (tests, embeddings) would allocate new
	// sessions outside its Project's session storage (architecture.md §2).
	const sessionDir = getDefaultSessionDir(cwd, agentDir);
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, sessionDir);

	if (options.sessionPath) {
		sessionManager.setSessionFile(options.sessionPath);
	}

	const gitStamps = options.gitStamps;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: runtimeCwd, sessionManager: sm }) => {
		const agentTools = options.agentTools?.provider.toolsFor(options.agentTools.parent) ?? [];
		const services = await createAgentSessionServices({
			cwd: runtimeCwd,
			agentDir,
			settingsManager,
			modelRuntime,
			// host/git-stamps.md: the bridge bundles the git-stamp writer into the
			// runtime's extension set.
			resourceLoaderOptions:
				gitStamps === null
					? undefined
					: {
							extensionFactories: [
								{
									name: GIT_STAMP_CUSTOM_TYPE,
									factory: gitStamps.factory,
									hidden: true,
								},
							],
						},
		});
		const result = await createAgentSessionFromServices({
			services,
			sessionManager: sm,
			model: options.model,
			customTools: [...(options.customTools ?? []), ...agentTools],
		});
		return {
			...result,
			services,
			diagnostics: services.diagnostics,
		};
	};

	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd,
		agentDir,
		sessionManager,
	});
	await runtime.session.bindExtensions({});

	return { session: runtime.session, sessionManager, runtime, modelRuntime };
}
