// ============================================================================
// endpoints — the Daemons this app can reach (ADR 18).
//
// The page's own origin is always an endpoint: the daemon that served this app
// is the default one, and its address is implicit. Every other endpoint is a
// saved absolute WebSocket URL. Endpoints are client configuration, not daemon
// state: they live in localStorage, they survive a daemon restart, and a
// removed endpoint takes only its own scoped state with it.
//
// An endpoint id is an address segment, so it is narrower than a Project id: it
// may not collide with the `@latest` session alias, and it must be usable in a
// URL without escaping.
// ============================================================================

/** The endpoint served from this page's origin. Always present, never
 * removable: it is where the app itself came from. The value is owned by the
 * URL grammar (`lib/routes.ts`), which is what keeps a bare route meaning this
 * endpoint; the registry re-exports it for its own consumers. */
import { DEFAULT_ENDPOINT_ID } from "../lib/routes.ts";

export { DEFAULT_ENDPOINT_ID };

const LS_KEY = "pi-bridge:endpoints";
const MAX_ENDPOINTS = 20;

/** One reachable Daemon. `url` is empty for the default endpoint (the page's
 * own origin) and an absolute `ws://` or `wss://` URL otherwise. */
export interface Endpoint {
	id: string;
	/** User-facing name; falls back to the URL host when empty. */
	label: string;
	url: string;
}

const ENDPOINT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** True for an id usable as a route segment. `latest` is reserved for the
 * session alias, and `default` names the page's own daemon. */
export function isValidEndpointId(id: string): boolean {
	return ENDPOINT_ID_RE.test(id) && id !== "latest";
}

/** The implicit endpoint for the page's own daemon. */
export function defaultEndpoint(): Endpoint {
	return { id: DEFAULT_ENDPOINT_ID, label: "this daemon", url: "" };
}

/** Every saved endpoint, default first. The default endpoint is synthesized,
 * so a cleared profile still reaches the daemon that served the app. */
export function loadEndpoints(): Endpoint[] {
	const saved: Endpoint[] = [];
	try {
		const raw = localStorage.getItem(LS_KEY);
		if (raw) {
			const parsed = JSON.parse(raw) as unknown;
			if (Array.isArray(parsed)) {
				for (const value of parsed) {
					const endpoint = parseEndpoint(value);
					if (endpoint) saved.push(endpoint);
				}
			}
		}
	} catch {
		// Unreadable storage means no extra endpoints, never a broken app.
	}
	return [defaultEndpoint(), ...saved.filter((endpoint) => endpoint.id !== DEFAULT_ENDPOINT_ID)];
}

export function findEndpoint(id: string): Endpoint | null {
	return loadEndpoints().find((endpoint) => endpoint.id === id) ?? null;
}

/**
 * Save one endpoint. The default endpoint is implicit: saving it is a no-op, and
 * its id can never be reassigned to another URL.
 */
export function saveEndpoint(endpoint: Endpoint): { ok: true } | { ok: false; error: string } {
	if (!isValidEndpointId(endpoint.id)) return { ok: false, error: `Invalid endpoint id: ${endpoint.id}` };
	if (endpoint.id === DEFAULT_ENDPOINT_ID) return { ok: true };
	const url = normalizeEndpointUrl(endpoint.url);
	if (!url) return { ok: false, error: "Endpoint URL must be ws:// or wss://" };
	// Re-adding an id replaces that entry; the default endpoint is implicit and
	// never enters the saved list.
	const others = loadEndpoints().filter((saved) => saved.id !== DEFAULT_ENDPOINT_ID && saved.id !== endpoint.id);
	const next = [...others, { id: endpoint.id, label: endpoint.label.trim(), url }];
	if (next.length > MAX_ENDPOINTS) return { ok: false, error: "Too many endpoints" };
	write(next);
	return { ok: true };
}

export function removeEndpoint(id: string): void {
	if (id === DEFAULT_ENDPOINT_ID) return;
	write(loadEndpoints().filter((endpoint) => endpoint.id !== DEFAULT_ENDPOINT_ID && endpoint.id !== id));
}

/**
 * The WebSocket URL for an endpoint. A relative or absent URL resolves against
 * the page's origin, so a same-host daemon on another port needs only
 * `ws://host:port` and the default endpoint needs nothing at all.
 */
export function endpointSocketUrl(endpoint: Endpoint): string {
	if (endpoint.url) return endpoint.url;
	const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
	return `${protocol}//${window.location.host}`;
}

/** Label for display: the explicit name, else the URL host, else the id. */
export function endpointDisplayName(endpoint: Endpoint): string {
	if (endpoint.label) return endpoint.label;
	if (!endpoint.url) return "this daemon";
	try {
		return new URL(endpoint.url).host;
	} catch {
		return endpoint.id;
	}
}

function parseEndpoint(value: unknown): Endpoint | null {
	if (value === null || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	if (typeof record.id !== "string" || !isValidEndpointId(record.id)) return null;
	if (typeof record.url !== "string") return null;
	const url = normalizeEndpointUrl(record.url);
	if (!url) return null;
	return { id: record.id, label: typeof record.label === "string" ? record.label : "", url };
}

/** Accept only absolute ws/wss URLs; anything else is a configuration error,
 * not something to guess about. */
function normalizeEndpointUrl(url: string): string | null {
	const trimmed = url.trim();
	if (trimmed === "") return "";
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
		return parsed.toString();
	} catch {
		return null;
	}
}

function write(endpoints: Endpoint[]): void {
	try {
		localStorage.setItem(LS_KEY, JSON.stringify(endpoints));
	} catch {
		// Storage unavailable: the endpoint list is session-only.
	}
}
