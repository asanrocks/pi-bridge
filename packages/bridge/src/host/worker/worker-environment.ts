// ============================================================================
// The Worker's environment — Project settings, the model catalogue, the
// pinned scope, and the repository read surface.
//
// This is the Worker's state that exists whether or not a Session is live, and
// it is the part of the service a Daemon serves verbatim: a remote Worker's
// filesystem and catalogue are not the Daemon's, so the Daemon keeps no second
// model runtime and reads no Project file (host/runtime.md §Worker service boundary).
//
// One owner per decision. The Project-settings chain resolves what a picked
// model's thinking level is before clamping; the global `enabledModels` scope
// has exactly one writer, serialized here because a replacement carries the
// whole ordered list; the repository reads are forwarded with no state of
// their own. The Worker supplies the two integration points: the Project
// resolver and the pinned-change announcement.
//
// Nothing here reaches an Activation, a listing, or a Session runtime. That is
// what lets the capability be built (and its catalogue reported) before any
// Session exists.
// ============================================================================

import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	DEFAULT_THINKING_LEVEL,
	DefaultResourceLoader,
	findInitialModel,
	type ModelRuntime,
	resolveModelScopeWithDiagnostics,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	type ModelInfo,
	type ModelRef,
	type PinnedModelInfo,
	type PinnedModelSelection,
	type ProjectInfo,
	THINKING_LEVEL_NAMES,
} from "../../core/index.ts";
import { createLifecycleScope } from "../lifecycle-scope.ts";
import { resolveVisibleModelKeys } from "../model-visibility.ts";
import {
	listDirectory,
	listFiles,
	readFileAtSnapshot,
	resolveGitBase,
	runGitDiff,
	runGitHistory,
	runGitRefs,
	runGitReset,
	runGitResetPreview,
	runGitShow,
} from "../repository/index.ts";
import { readBridgeSettings } from "../settings.ts";
import type { ProjectConfig } from "../storage/contract.ts";
import type { WorkerEnvironment, WorkerInfo } from "./contract.ts";

export interface LocalEnvironmentOptions {
	/** The Projects this Worker serves, in configuration order. */
	readonly projects: readonly ProjectConfig[];
	/** Resolve a configured Project or throw (`Unknown project: <id>`). The
	 * Worker owns the message so an unroutable id reads the same everywhere. */
	readonly project: (projectId: string) => ProjectConfig;
	readonly agentDir: string;
	readonly modelRuntime: ModelRuntime;
	/** Per-Project settings, created from `agentDir` when absent (test seam). */
	readonly projectSettings?: Map<string, SettingsManager>;
	/** The daemon-global settings (the `enabledModels` scope), created from
	 * `agentDir` when absent (test seam). */
	readonly globalSettings?: SettingsManager | null;
	/** The thinking level a fresh session on a picked model resolves to before
	 * clamping. Defaults to the Project-settings chain this environment owns. */
	readonly requestedThinkingLevel?: (projectId: string, provider: string, modelId: string) => string;
	/** The global pinned scope was rewritten. Whether to announce it is the
	 * Worker's call: a disposed Worker has no listeners left to tell. */
	readonly onPinnedModelsChanged: () => void;
}

/** The environment capability: the contract surface `WorkerService` spreads,
 * plus the two seams only the Worker itself uses — the pre-clamp thinking
 * level Session creation applies, and the settings drain disposal awaits. */
export interface LocalWorkerEnvironment {
	readonly service: WorkerEnvironment;
	/** The level a picked model resolves to, clamped by the runtime that applies
	 * it. Injected by tests; otherwise the Project's per-model override, its
	 * default, then pi's `DEFAULT_THINKING_LEVEL`. */
	requestedThinkingLevel(projectId: string, provider: string, modelId: string): string;
	/** Drain the serialized pinned-scope writes. Idempotent. */
	close(): Promise<void>;
}

export function createLocalEnvironment(options: LocalEnvironmentOptions): LocalWorkerEnvironment {
	const projectSettings = options.projectSettings ?? new Map<string, SettingsManager>();
	if (options.projectSettings === undefined) {
		for (const project of options.projects) {
			try {
				projectSettings.set(project.id, SettingsManager.create(project.cwd, options.agentDir));
			} catch {
				// Unreadable settings degrade to the model-runtime defaults.
			}
		}
	}
	let globalSettings: SettingsManager | null = options.globalSettings ?? null;
	if (options.globalSettings === undefined) {
		try {
			globalSettings = SettingsManager.create(process.cwd(), options.agentDir);
		} catch {
			globalSettings = null;
		}
	}
	/** One mutation at a time, in arrival order: `setPinnedModels` rewrites the
	 * global scope, so concurrent writes would drop one another. */
	const settingsMutations = createLifecycleScope();

	const requestedThinkingLevel = (projectId: string, provider: string, modelId: string): string => {
		const injected = options.requestedThinkingLevel?.(projectId, provider, modelId);
		if (injected !== undefined) return injected;
		const settings = projectSettings.get(projectId);
		return (
			settings?.getModelThinkingLevel(provider, modelId) ??
			settings?.getDefaultThinkingLevel() ??
			DEFAULT_THINKING_LEVEL
		);
	};

	/** Resolve pi's global `enabledModels` scope into the pinned list (ADR 15).
	 * Project-level overrides are intentionally ignored: pinned models is one
	 * daemon-global concept. */
	const resolvePinnedModels = async (): Promise<PinnedModelInfo[]> => {
		const patterns = globalSettings?.getGlobalSettings().enabledModels;
		if (!patterns || patterns.length === 0) return [];
		const { scopedModels: resolved } = await resolveModelScopeWithDiagnostics(patterns, options.modelRuntime);
		return resolved.map((sm) => ({
			provider: sm.model.provider,
			id: sm.model.id,
			name: sm.model.name ?? sm.model.id,
			thinkingLevel: sm.thinkingLevel,
		}));
	};

	/** The model and thinking level a fresh session in a Project resolves to —
	 * the same `findInitialModel` call a fresh Manager's session performs. */
	const projectDefaults = async (
		projectId: string,
	): Promise<{ model: ModelRef | null; thinkingLevel: string | null }> => {
		const settings = projectSettings.get(projectId);
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: false,
			...(settings
				? {
						defaultProvider: settings.getDefaultProvider(),
						defaultModelId: settings.getDefaultModel(),
						defaultThinkingLevel: settings.getDefaultThinkingLevel(),
						modelThinkingLevels: settings.getAllModelThinkingLevels(),
					}
				: {}),
			modelRuntime: options.modelRuntime,
		});
		return {
			model: result.model ? { provider: result.model.provider, modelId: result.model.id } : null,
			thinkingLevel: result.model ? result.thinkingLevel : null,
		};
	};

	return {
		service: {
			info: async (): Promise<WorkerInfo> => {
				const models: ModelInfo[] = options.modelRuntime.getAvailableSnapshot().map((m) => ({
					provider: m.provider,
					providerName: options.modelRuntime.getProvider(m.provider)?.name,
					id: m.id,
					name: m.name ?? m.id,
					reasoning: m.reasoning ?? false,
					supportedThinkingLevels: getSupportedThinkingLevels(m),
					contextWindow: m.contextWindow,
				}));
				const visiblePatterns = readBridgeSettings(options.agentDir).visibleModels ?? [];
				const visibleModels = visiblePatterns.length > 0 ? resolveVisibleModelKeys(visiblePatterns, models) : [];
				const projectInfos: ProjectInfo[] = await Promise.all(
					options.projects.map(async (p) => {
						const defaults = await projectDefaults(p.id);
						return {
							id: p.id,
							cwd: p.cwd,
							defaultModel: defaults.model,
							defaultThinkingLevel: defaults.thinkingLevel,
						};
					}),
				);
				return {
					projects: projectInfos,
					models,
					pinnedModels: await resolvePinnedModels(),
					visibleModels,
					thinkingLevels: [...THINKING_LEVEL_NAMES],
				};
			},

			setPinnedModels: (models: PinnedModelSelection[]) =>
				settingsMutations.run(async (): Promise<void> => {
					const settings = globalSettings;
					if (!settings) throw new Error("No global settings available");
					// A replacement is a proposal: the client cannot know the catalogue,
					// so an entry the runtime cannot resolve is dropped rather than
					// written, and the push reports the result. Position is meaning, so
					// the first occurrence of an identity wins and nothing is re-sorted.
					// The level suffix rides through verbatim, which is what keeps a
					// reorder from silently changing what a pin means.
					const seen = new Set<string>();
					const patterns: string[] = [];
					for (const entry of models) {
						const key = `${entry.provider}/${entry.id}`;
						const lower = key.toLowerCase();
						if (seen.has(lower)) continue;
						if (!options.modelRuntime.getModel(entry.provider, entry.id)) continue;
						seen.add(lower);
						const level =
							entry.thinkingLevel !== undefined && THINKING_LEVEL_NAMES.includes(entry.thinkingLevel)
								? entry.thinkingLevel
								: undefined;
						patterns.push(level === undefined ? key : `${key}:${level}`);
					}
					settings.setEnabledModels(patterns.length > 0 ? patterns : undefined);
					await settings.flush();
					options.onPinnedModelsChanged();
				}),

			listFiles: async (prefix: string, projectId: string) => listFiles(prefix, options.project(projectId).cwd),
			readFile: async (path: string, state?: string, encoding?: "base64") =>
				readFileAtSnapshot(path, state ?? "worktree", encoding),
			listDirectory: async (path: string, state?: string) => listDirectory(path, state ?? "worktree"),
			gitShow: async (commit: string, cwd: string) => runGitShow(commit, cwd),
			gitBase: async (directory: string, commit: string) => resolveGitBase(directory, commit),
			gitDiff: async (directory: string, oldState: string, newState: string) =>
				runGitDiff(oldState, newState, directory),
			gitHistory: async (
				directory: string,
				options: { scope?: "branch" | "all"; ref?: string; max?: number; skip?: number; withMessage?: boolean },
			) => runGitHistory(directory, options),
			gitRefs: async (directory: string) => runGitRefs(directory),
			gitResetPreview: async (directory: string, target: string) => runGitResetPreview(directory, target),
			gitReset: async (directory: string, target: string, options: { clean: boolean; expectedHead: string }) =>
				runGitReset(directory, target, options),
		},
		requestedThinkingLevel,
		close: () => settingsMutations.close(),
	};
}

/** Register the providers disk extensions add, so `info()` reports them before
 * any Session exists. A broken extension degrades to the plain catalogue
 * instead of failing startup. */
export async function loadExtensionProviders(modelRuntime: ModelRuntime, agentDir: string): Promise<void> {
	try {
		const cwd = process.cwd();
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await resourceLoader.reload();
		const extensionsResult = resourceLoader.getExtensions();
		for (const { name, config } of extensionsResult.runtime.pendingProviderRegistrations) {
			modelRuntime.registerProvider(name, config);
		}
		for (const { provider } of extensionsResult.runtime.pendingNativeProviderRegistrations) {
			modelRuntime.registerNativeProvider(provider);
		}
		modelRuntime.setProxyResolvers(extensionsResult.runtime.proxyResolvers);
	} catch (error) {
		console.error(`Worker: extension load failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}
