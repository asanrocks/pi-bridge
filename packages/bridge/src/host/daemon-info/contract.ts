// ============================================================================
// Daemon info contract — the one owner of the daemon aggregate frame.
//
// `getDaemonInfo` and `daemon_info_changed` carry one shape, so the baseline a
// client reads and the stream that supersedes it cannot drift. The aggregate is
// the merge over every accepted registration; the revision is minted once per
// read and is what lets a client keep the newer of a reply and a push that
// crossed (core/protocol.md §Push frames).
//
// The source is structural — anything that reports a registration's
// environment — so this component names no Worker type and stays a value
// aggregator.
// ============================================================================

import type { BuildStamp, DaemonInfo, ModelInfo, PinnedModelInfo, ProjectInfo } from "../../core/index.ts";

/** What one registration serves, merged into the Daemon's aggregate. */
export interface RegistrationInfo {
	readonly projects: ProjectInfo[];
	readonly models: ModelInfo[];
	readonly pinnedModels: PinnedModelInfo[];
	readonly visibleModels: string[];
	readonly thinkingLevels: string[];
}

/** One registration as this owner reads it. A read, not a value: the pinned
 * scope is Worker-owned, so the aggregate re-states what the registration
 * reports now. */
export interface RegistrationSource {
	info(): Promise<RegistrationInfo>;
}

export interface DaemonInfoPublicationOptions {
	/** Every accepted registration, read once per aggregate. */
	readonly sources: () => readonly RegistrationSource[];
	/** This Daemon's build, reported on every frame. */
	readonly build: BuildStamp;
	/** Deliver one frame to every Connection. */
	readonly broadcast: (frame: DaemonInfo & { kind: "daemon_info_changed" }) => void;
}

export interface DaemonInfoPublication {
	/** One serialized aggregate read: the revision is minted at read start, so a
	 * higher revision always names the later read. */
	read(): Promise<DaemonInfo>;
	/** Announce the aggregate after a registration or the pinned scope moved.
	 * Triggers coalesce: one read serves everything that landed before it
	 * started. */
	schedule(): void;
	/** Stop announcing. A publication already awaiting its read resolves
	 * without pushing. */
	dispose(): void;
}
