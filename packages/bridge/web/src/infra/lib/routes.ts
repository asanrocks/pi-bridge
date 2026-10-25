// ============================================================================
// routes — URL projection of the current endpoint and session address
// (ADR 11, ADR 13, ADR 18).
//
//   /                                   launcher: projects + active sessions
//   /@latest                            session alias — resolved at boot,
//                                       never rewritten to its target
//   /<projectId>                        Project home on the default endpoint
//   /<projectId>/<relative-stem>        one session on the default endpoint
//   /@<endpointId>/<projectId>          another daemon's Project home
//   /@<endpointId>/<projectId>/<stem>   another daemon's session
//
// The default endpoint is the daemon that served this page, so its routes stay
// bare: existing links keep working and `@latest` keeps its meaning. Any other
// daemon needs its id in the URL, because two daemons may serve the same
// Project name and the address alone cannot disambiguate them.
//
// Aliases and endpoint prefixes share the `@` sigil but not the shape: an alias
// is a single segment, an endpoint prefix is followed by a Project. The alias
// namespace stays closed — `@latest` is the only alias — and the two cannot
// shadow each other because a Project segment always follows an endpoint id.
//
// The session path is the remainder of the URL after the Project segment, so
// nested stems are supported. Each segment is percent-encoded; parsing decodes
// each segment once, so a stem containing a literal `%2F` round-trips as
// `%252F`. The URL is read at boot and written with replaceState — never a
// second live navigation state machine.
// ============================================================================

/** Alias charset — a narrower shape than Project ids, which may be any
 * non-empty, non-relative segment that does not begin with `@`. */
const ALIAS_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Endpoint ids are a route segment; `latest` is reserved for the alias. */
const ENDPOINT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The bare-route endpoint: the daemon that served this page. A literal so the
 * URL grammar does not import the endpoint registry; `defaultEndpoint().id` is
 * this same value. */
export const DEFAULT_ENDPOINT_ID = "default";

export type Route =
	| { kind: "launcher" }
	| { kind: "alias"; alias: string; endpointId: string }
	| { kind: "project"; endpointId: string; projectId: string }
	| { kind: "session"; endpointId: string; projectId: string; stem: string };

/** Endpoint syntax without importing the registry (this module owns the URL
 * grammar, and the registry owns storage). */
export function isValidEndpointSegment(id: string): boolean {
	return ENDPOINT_RE.test(id) && id !== "latest";
}

export function parseRoute(pathname: string): Route {
	const parts = pathname.split("/").filter((p) => p !== "");
	if (parts.length === 0) return { kind: "launcher" };
	const decoded: string[] = [];
	for (const part of parts) {
		try {
			decoded.push(decodeURIComponent(part));
		} catch {
			return { kind: "launcher" };
		}
	}
	const first = decoded[0] as string;
	// A single `@x` segment is an alias (ADR 13). With more segments the first
	// one names an endpoint; anything else is unaddressable and falls back.
	if (first.startsWith("@")) {
		const rest = decoded.slice(1);
		if (rest.length === 0) {
			const alias = first.slice(1);
			return ALIAS_RE.test(alias) ? { kind: "alias", alias, endpointId: DEFAULT_ENDPOINT_ID } : { kind: "launcher" };
		}
		const endpointId = first.slice(1);
		if (!isValidEndpointSegment(endpointId)) return { kind: "launcher" };
		// `/@endpoint/@alias`: an alias resolved against one saved daemon. This is
		// the scoped form of a bare alias, and its shape still cannot collide with
		// a Project because a Project id never begins with `@`.
		if (rest.length === 1 && rest[0].startsWith("@")) {
			const alias = rest[0].slice(1);
			return ALIAS_RE.test(alias) ? { kind: "alias", alias, endpointId } : { kind: "launcher" };
		}
		// Only the Project segment is barred from `@`; a Session stem may begin with
		// it. Any other `@`-prefixed first segment is the alias namespace, which
		// cannot name a Project, so the address is unrepresentable and falls back
		// like any other unknown route.
		if (rest[0]?.startsWith("@")) return { kind: "launcher" };
		return projectOrSession(endpointId, rest);
	}
	return projectOrSession(DEFAULT_ENDPOINT_ID, decoded);
}

function projectOrSession(endpointId: string, segments: string[]): Route {
	const projectId = segments[0];
	if (projectId === undefined || projectId === "") return { kind: "launcher" };
	if (segments.length === 1) return { kind: "project", endpointId, projectId };
	const stem = segments.slice(1).join("/");
	if (stem === "") return { kind: "project", endpointId, projectId };
	return { kind: "session", endpointId, projectId, stem };
}

function encodeSegment(segment: string): string {
	return encodeURIComponent(segment);
}

export function launcherPath(): string {
	return "/";
}

/** The alias URL keeps its literal sigil: `@` is a legal path character and
 * stays outside the encoded Project-id charset. */
export function aliasPath(alias: string, endpointId: string = DEFAULT_ENDPOINT_ID): string {
	return `${prefix(endpointId)}/@${alias}`;
}

/** A prefix for routes that do not address the default endpoint. */
function prefix(endpointId: string): string {
	return endpointId === DEFAULT_ENDPOINT_ID ? "" : `/@${encodeSegment(endpointId)}`;
}

export function projectPath(endpointId: string, projectId: string): string {
	return `${prefix(endpointId)}/${encodeSegment(projectId)}`;
}

export function sessionPath(endpointId: string, projectId: string, stem: string): string {
	const encoded = stem.split("/").map(encodeSegment).join("/");
	return `${prefix(endpointId)}/${encodeSegment(projectId)}/${encoded}`;
}

/** Write the address into the URL without a history entry (ADR 11). */
export function writeRoute(route: Route): void {
	const path =
		route.kind === "launcher"
			? launcherPath()
			: route.kind === "alias"
				? aliasPath(route.alias, route.endpointId)
				: route.kind === "project"
					? projectPath(route.endpointId, route.projectId)
					: sessionPath(route.endpointId, route.projectId, route.stem);
	if (window.location.pathname !== path) {
		window.history.replaceState(null, "", path);
	}
}
