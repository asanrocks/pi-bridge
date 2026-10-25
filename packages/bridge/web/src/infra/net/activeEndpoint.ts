// ============================================================================
// activeEndpoint — the endpoint a *user action* addresses (ADR 18).
//
// The route names the endpoint; the store records it. A user action (open this
// row, send this prompt, close this Session) is composed for the endpoint on
// screen, so it reads the routed endpoint once, at the start, and captures it.
//
// The capture is the whole point: everything after an `await` — a store write,
// a cache key, an address-index entry, a navigation decision — uses the
// captured value, never this function again. Writing code may call it at the
// start of a user action; reply handlers and persistence writers must not.
// ============================================================================

import { getStore } from "../state/store.tsx";
import { DEFAULT_ENDPOINT_ID } from "./endpoints.ts";

/** The routed endpoint, or the default endpoint (this page's daemon). */
export function activeEndpointId(): string {
	return getStore().getState().currentEndpointId ?? DEFAULT_ENDPOINT_ID;
}
