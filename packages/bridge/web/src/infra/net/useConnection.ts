// ============================================================================
// useConnection — mount-time connection ownership for the shell.
//
// The sockets themselves live in `connectionRegistry`: one live connection per
// endpoint, each with its own reconnect loop. This hook only decides which
// endpoint is routed at boot, runs the cache-first local restore, wires the pull
// drainer, and hands the shell the retry affordance it renders.
//
// The URL is the navigation source of truth (ADR 11): boot resolves `/`,
// `/<projectId>`, or `/<projectId>/<stem>`, and every reconnect or
// re-activation re-resolves it through the registry.
// ============================================================================

import { useCallback, useEffect } from "react";
import { parseRoute } from "../lib/routes.ts";
import { getStore } from "../state/store.tsx";
import { getConnectionManager } from "./connectionRegistry.ts";
import { DEFAULT_ENDPOINT_ID } from "./endpoints.ts";
import { flushPullQueue } from "./pullLoop.ts";
import { setDrainer } from "./pullQueue.ts";
import { restoreLocalSession } from "./sessionBoot.ts";

export function useConnection(): { retry: () => void; switchEndpoint: (endpointId: string) => void } {
	useEffect(() => {
		const manager = getConnectionManager();
		setDrainer(() => {
			void flushPullQueue();
		});
		// The route names the endpoint, so it is committed before anything reads
		// a scoped key. Cache-first boot then restores the route's session from the
		// local cache in parallel with the first connect, so the conversation
		// paints before the wire answers.
		const route = parseRoute(window.location.pathname);
		const endpointId = route.kind === "launcher" ? DEFAULT_ENDPOINT_ID : route.endpointId;
		if (route.kind === "session") {
			// Commit the endpoint before the cache read: the address index and the
			// cache are endpoint-scoped, so restoring under the previous scope would
			// look up the wrong daemon's Session.
			getStore()
				.getState()
				.setCurrentEndpoint(endpointId === DEFAULT_ENDPOINT_ID ? null : endpointId);
			void restoreLocalSession(endpointId, route.projectId, route.stem);
		}
		void manager.activate(endpointId);
		return () => {
			setDrainer(null);
			// Every socket belongs to this mount: unmount closes them rather than
			// leaving background retry loops running.
			manager.stop();
		};
	}, []);

	const retry = useCallback(() => {
		getConnectionManager().retry();
	}, []);

	const switchEndpoint = useCallback((endpointId: string) => {
		void getConnectionManager().switchEndpoint(endpointId);
	}, []);

	return { retry, switchEndpoint };
}
