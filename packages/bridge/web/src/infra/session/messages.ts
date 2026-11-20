// ============================================================================
// The reactor's alphabet — every message one controller instance applies, the
// callback that settles a caller, and the two results a decision reaches
// without a round trip.
//
// The step and its effects exchange values through this union and nothing
// else. An intent is a message, a completion is a message, and an observation
// the transport delivers becomes one; the effect that produced a completion
// can therefore not mutate anything, and the step that receives it decides
// every outcome. A completion carries the identity of the intent that admitted
// it (its `intent` epoch, or the creation's `operationId`), so the step settles
// a superseded straggler without asking which view is active now.
//
// An intent's identity is the reactor epoch of the message that admitted it and
// nothing else: no counter beside it, and no second epoch to compare against.
// The attachment an intent acquires is identified by the generation the host
// mints for it (`core/protocol.md §Attachment generations`): the frames and the
// reply of one attach carry it, so "is this the attachment I hold" is one
// comparison against a value the host decided.
// ============================================================================

import type { ImageContent, ModelRef, PatchOp } from "../../../../src/core/document/contract.ts";
import type { SessionInfo, SessionRef } from "../../../../src/core/protocol/contract.ts";
import type { CachedPrefix, LocalSeed, SessionResult, SessionView } from "./contract.ts";

/** Settles one caller from the step that decides its request's outcome. A
 * cancelled or superseded intent settles here too, so every operation
 * resolves exactly once and never observes an unhandled rejection. */
export type Reply = (result: SessionResult) => void;

/** A caller settles once. A superseded or cancelled intent can reach two
 * settlement paths — the step that supersedes it and its own late completion —
 * and only the first describes what happened to it, so the second is a no-op
 * instead of a second resolve. */
export function once(reply: Reply): Reply {
	let settled = false;
	return (result) => {
		if (settled) return;
		settled = true;
		reply(result);
	};
}

/** No client is attached: the request never reached the wire. */
export const NOT_CONNECTED: SessionResult = {
	kind: "failed",
	failure: { kind: "unavailable", message: "not connected" },
};

/** The instance closed before it could decide: admitted work drains, but a
 * request that had not started settles here rather than running. */
export const CLOSED: SessionResult = {
	kind: "failed",
	failure: { kind: "unavailable", message: "navigation closed" },
};

export type ControllerMessage =
	// User navigation: sidebar, history, alias button. `mode` distinguishes
	// the navigate staging (candidate switch, rollback) from the boot
	// staging (mirror seeding, Project-home fallback); the `@latest` flow
	// stages with boot semantics after its resolution.
	| {
			kind: "open";
			view: SessionView & { kind: "session" };
			sessionIdHint?: string;
			mode?: "navigate" | "boot";
			reply?: Reply;
	  }
	// Route/reconnect-driven open (the URL already names the target).
	| { kind: "boot"; view: SessionView & { kind: "session" }; reply?: Reply }
	// Alias resolution (user press / boot-reconnect). The completion of the
	// lookup effect: it carries the id of the alias intent that started it, so
	// a resolution that lands after a newer intent commits nothing. The alias's
	// scope is part of the intent: the root form spans Projects, a Project's
	// `@latest` resolves inside it.
	| { kind: "latest"; aliasProjectId: string | null; reply?: Reply }
	| { kind: "bootLatest"; aliasProjectId: string | null; reply?: Reply }
	| {
			kind: "latestResolved";
			intent: number;
			boot: boolean;
			aliasProjectId: string | null;
			target: SessionInfo | null;
			reply?: Reply;
	  }
	// Cache-prepare completion: carries the intent it belongs to, the target it
	// captured at staging, and the cached prefix it read. The step seeds (or,
	// when superseded, settles the caller and admits nothing — see the
	// admission gate) and admits the open RPC for the owning intent only.
	| {
			kind: "prepared";
			intent: number;
			view: SessionView & { kind: "session" };
			reply: Reply | undefined;
			/** The cached prefix the prepare effect read; the seeding step, not
			 * the effect, decides what it becomes. */
			seed: CachedPrefix | null;
	  }
	// The open RPC's completion.
	| {
			kind: "openSettled";
			intent: number;
			result: SessionResult;
			/** The attachment generation the reply names: the same value the frames
			 * this transition caused carry, so the step confirms a commit by one
			 * comparison instead of keeping a flag for it. Absent on a refusal,
			 * which names no attachment. */
			generation?: number;
			/** Settles a superseded straggler's caller (its pending slot is gone). */
			reply?: Reply;
	  }
	| { kind: "project"; projectId: string; mode: "navigate" | "boot"; reply?: Reply }
	| { kind: "projectSettled"; intent: number; projectId: string; result: SessionResult; reply?: Reply }
	| { kind: "launcher"; mode: "navigate" | "boot"; reply?: Reply }
	| { kind: "launcherSettled"; intent: number; result: SessionResult; reply?: Reply }
	// A creation intent (the newSession verb): the operation id is minted
	// here, recorded as the current creation, and carried by the RPC effect.
	// The server's reply and the transition's initial-sync frame both carry
	// it back, so both can be attributed to the intent that admitted them.
	| {
			kind: "create";
			projectId: string;
			text: string;
			operationId: string;
			images?: ImageContent[];
			model?: ModelRef;
			thinkingLevel?: string;
			reply?: Reply;
	  }
	// The creation RPC's completion. A creation selects no view: the initial-sync
	// frame installed the address when it committed, and this settlement only
	// frees the slot.
	| {
			kind: "createSettled";
			operationId: string;
			result: SessionResult;
			reply?: Reply;
	  }
	// The host's terminal ownership push for an address, carrying the
	// attachment generation it severed (architecture.md §7) — required on every
	// observation frame.
	| { kind: "closed"; projectId: string; stem: string; generation: number }
	// The daemon's routing table lost Projects: a registration withdrew or died.
	// Their homes and Sessions have nowhere to be, and no attachment describes
	// the loss (the Daemon severed each attachment through `closed`).
	| { kind: "projectsRemoved"; projectIds: string[] }
	// An address-bearing initial-sync frame (replace: ops null; cursor-aware
	// delta: ops set), delivered by the connection pipeline as a typed
	// observation event. `operationId` is present when the frame was emitted
	// by a newSession transition; `generation` names the attachment whose
	// stream the frame belongs to (architecture.md §7) and is required on every
	// observation frame.
	| {
			kind: "sync";
			ref: SessionRef;
			ops: PatchOp[] | null;
			operationId?: string;
			generation: number;
	  }
	// A cache-first local restore completed (core/sync.md, value-only per architecture.md §7):
	// the values the cache read produced. The controller decides whether they
	// become visible — the restore itself writes nothing.
	| { kind: "localSeed"; seed: LocalSeed };
