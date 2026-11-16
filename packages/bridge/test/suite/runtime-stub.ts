// Test seam: present a hand-built Manager as the Session runtime component's
// builder. Production code cannot reach this (the boundary check covers src/),
// and the builder is the component's own, so a stub runtime exercises the real
// binding, admission, and close path without reimplementing the actor.

import { builderForManager } from "../../src/host/session-runtime/create.ts";
import type { SessionRuntimeBuilder, SessionRuntimeOptions } from "../../src/host/session-runtime/index.ts";
import type { Manager } from "../../src/host/session-runtime/manager.ts";
import type { LocalRuntimeFactory } from "../../src/host/worker-local.ts";

export function runtimeBuilderFromManager(manager: Manager): SessionRuntimeBuilder {
	return builderForManager(manager);
}

/** Adapt a Manager-returning factory to the runtime factory the Worker and the
 * Daemon accept. Tests keep their stub Managers; the component still does the
 * binding. */
export function runtimeFactoryOf(create: (opts: SessionRuntimeOptions) => Promise<Manager>): LocalRuntimeFactory {
	return async (opts) => runtimeBuilderFromManager(await create(opts));
}
