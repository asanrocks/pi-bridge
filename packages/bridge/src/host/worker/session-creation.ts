// ============================================================================
// Fresh Session creation — the one choreography that turns a Project's first
// message into a registered Activation.
//
// The Worker resolves the Project and refuses admission while it is shutting
// down; everything that owns a runtime for the creation window is here, so the
// shutdown drain and the failure cleanup cannot disagree. The sequence is one
// registry-tracked creation: the runtime is built, its allocated stem is
// derived from the session file, a duplicate address is refused before
// registration, the pre-session model and thinking level are applied, and only
// then is the first prompt admitted — the initial sync the caller installs
// afterwards therefore carries the in-flight turn on the chosen model, and no
// empty Session exists while the user types (ADR 12).
//
// Failure belongs to the same scope: a stem that cannot be derived discards the
// builder, a refused preflight or unknown model collects the fresh
// registration, and a factory that completes after shutdown began is disposed
// inside the operation the drain awaits. The caller installs the observation
// and mints its target; this module never sees an observation sink.
// ============================================================================

import type { ImageContent, ModelRef } from "../../core/index.ts";
import type { SessionListings } from "../listings/index.ts";
import type { SessionRuntimeBuilder } from "../session-runtime/index.ts";
import type { ProjectConfig } from "../storage/contract.ts";
import { stemFromSessionPath } from "../storage/index.ts";
import type { ActivationRecord, ActivationRegistry } from "./activation-registry.ts";

/** The pre-session choices the Project home carries into a fresh Session. A
 * subset of `CreateSessionOptions` by construction: the observation sink is the
 * caller's business. */
export interface FreshSessionChoices {
	/** The first prompt's text. Required: a Session with no admitted turn is
	 * never created. */
	readonly text: string;
	readonly images?: ImageContent[];
	/** The Project home's picked model; a pick without a level receives the
	 * Project-settings chain's level. */
	readonly model?: ModelRef;
	readonly thinkingLevel?: string;
}

/** What the choreography needs: the registry surface it owns the address
 * through, the Worker's runtime factory, and the two listing consequences a
 * submitted turn has. */
export interface SessionCreationDeps {
	/** The registry operations the creation window uses: the tracked creation
	 * (so shutdown drains it), the address index (so a duplicate is refused),
	 * registration, and the cleanup collection of a failed creation. */
	readonly registry: Pick<ActivationRegistry, "runCreation" | "byAddressAny" | "register" | "collect">;
	/** Build a runtime for the Project, unbound. The Worker supplies the
	 * environment and the agent tools, which are not this module's to know. */
	readonly createRuntime: (project: ProjectConfig) => Promise<SessionRuntimeBuilder>;
	/** The level a picked model resolves to before clamping: the Project's
	 * settings decision, read through the environment capability. */
	readonly requestedThinkingLevel: (projectId: string, provider: string, modelId: string) => string;
	/** A turn places its Session in Inbox before admission; a refusal restores
	 * the placement it replaced. */
	readonly admit: SessionListings["admit"];
	/** The durable creation stales the Project's cached history. */
	readonly note: SessionListings["note"];
}

export interface SessionCreation {
	/** Create and register a fresh Session, with its first prompt admitted. The
	 * returned record is live; the caller installs the observation that keeps
	 * it so. */
	create(project: ProjectConfig, choices: FreshSessionChoices): Promise<ActivationRecord>;
}

export function createSessionCreation(deps: SessionCreationDeps): SessionCreation {
	return {
		create: (project, choices) => {
			const { text, images, model, thinkingLevel } = choices;
			// The whole runtime-owning phase — creation, registration, and the
			// pre-attach choices — runs as one registry-tracked creation, so a
			// factory that completes after shutdown began is discarded inside the
			// operation the shutdown drain awaits.
			return deps.registry.runCreation(async () => {
				const builder = await deps.createRuntime(project);
				let stem: string;
				try {
					stem = stemFromSessionPath(project, builder.sessionFile);
				} catch (err) {
					await builder.discard();
					throw err;
				}
				// Registration is what claims the address, so a duplicate is
				// refused before it can reach the registry's claim.
				if (deps.registry.byAddressAny(project.id, stem) !== undefined) {
					await builder.discard();
					throw new Error(`Session already active: ${stem}`);
				}
				let record: ActivationRecord;
				try {
					record = await deps.registry.register(builder, {
						projectId: project.id,
						sessionId: builder.sessionId,
						stem,
					});
				} catch (error) {
					await builder.discard();
					throw error;
				}
				const runtime = record.runtime;
				// Pre-session choices from the Project home (ADR 12 slice): apply the
				// picked model and thinking level, then admit the first prompt (with
				// its attachments) before the observation — the initial sync carries
				// the in-flight turn on the chosen model, and no empty session exists
				// while the user types. A refused admission or unknown model disposes
				// the fresh activation.
				try {
					// The level a picked model resolves to is the Project's settings
					// decision; the runtime applies both choices before the turn.
					const fallbackThinkingLevel =
						model && thinkingLevel === undefined
							? deps.requestedThinkingLevel(project.id, model.provider, model.modelId)
							: undefined;
					await builder.applySelection({
						...(model === undefined ? {} : { model }),
						...(thinkingLevel === undefined && fallbackThinkingLevel === undefined
							? {}
							: { thinkingLevel: thinkingLevel ?? fallbackThinkingLevel }),
					});
					// The first prompt places the Session like any other message, in
					// Inbox, and a refused preflight restores the placement it replaced.
					await deps.admit({ projectId: project.id, stem: record.ref.stem }, () =>
						runtime.commands().prompt(text, images),
					);
					deps.note({ kind: "created", address: record.ref });
				} catch (err) {
					await deps.registry.collect(record);
					throw err;
				}
				return record;
			});
		},
	};
}
