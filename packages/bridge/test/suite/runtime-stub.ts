// Test seam: the one sanctioned door to the Session runtime component's
// implementation for tests. Production code cannot reach this (the boundary
// check covers src/), and every other test file imports only the component's
// public entry plus the helpers here, so a cross-component test cannot grow a
// private dependency on the Manager or the actor by accident.
//
// The helpers preserve the real production path: a Manager-shaped double is
// installed through the component's own builder, so binding, admission, and
// close are the code under test rather than a reimplementation.

import { createSessionActor, type SessionActor } from "../../src/host/session-runtime/actor.ts";
import { builderForManager } from "../../src/host/session-runtime/create.ts";
import type { SessionRuntimeBuilder, SessionRuntimeOptions } from "../../src/host/session-runtime/index.ts";
import { type CompletionTimedCommands, createManager, type Manager } from "../../src/host/session-runtime/manager.ts";
import { createSessionPublication } from "../../src/host/session-runtime/publication.ts";
import type { LocalRuntimeFactory } from "../../src/host/worker/index.ts";

export { builderForManager, createManager, createSessionActor, createSessionPublication };
export type { CompletionTimedCommands, Manager, SessionActor };

export function runtimeBuilderFromManager(manager: Manager): SessionRuntimeBuilder {
	return builderForManager(manager);
}

/** Adapt a Manager-returning factory to the runtime factory the Worker and the
 * Daemon accept. Tests keep their stub Managers; the component still does the
 * binding. */
export function runtimeFactoryOf(create: (opts: SessionRuntimeOptions) => Promise<Manager>): LocalRuntimeFactory {
	return async (opts) => runtimeBuilderFromManager(await create(opts));
}
