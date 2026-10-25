// routes unit tests — the URL ⇄ address projection (ADR 11). Pure functions
// only; writeRoute touches window and is covered by the app's behavior.

import { describe, expect, it } from "vitest";
import { aliasPath, launcherPath, parseRoute, projectPath, sessionPath } from "./routes.ts";

describe("parseRoute", () => {
	it("parses /, project, and session routes", () => {
		expect(parseRoute("/")).toEqual({ kind: "launcher" });
		expect(parseRoute("/myproj")).toEqual({ kind: "project", endpointId: "default", projectId: "myproj" });
		expect(parseRoute("/myproj/stem")).toEqual({
			kind: "session",
			endpointId: "default",
			projectId: "myproj",
			stem: "stem",
		});
		// The stem is the whole remainder — nested stems keep their slashes.
		expect(parseRoute("/myproj/2026-01-01/a-b_c")).toEqual({
			kind: "session",
			endpointId: "default",
			projectId: "myproj",
			stem: "2026-01-01/a-b_c",
		});
	});

	it("percent-decodes each segment once", () => {
		expect(parseRoute("/my%20proj")).toEqual({ kind: "project", endpointId: "default", projectId: "my proj" });
		// A stem containing a literal %2F round-trips as %252F: one decode.
		expect(parseRoute("/myproj/a%252Fb")).toEqual({
			kind: "session",
			endpointId: "default",
			projectId: "myproj",
			stem: "a%2Fb",
		});
	});

	it("falls back to the launcher on malformed encoding and empty paths", () => {
		expect(parseRoute("/%")).toEqual({ kind: "launcher" });
		expect(parseRoute("///")).toEqual({ kind: "launcher" });
	});

	it("parses the alias namespace (ADR 13)", () => {
		expect(parseRoute("/@latest")).toEqual({ kind: "alias", alias: "latest", endpointId: "default" });
		// %40 decodes to @ — one decode, like any segment.
		expect(parseRoute("/%40latest")).toEqual({ kind: "alias", alias: "latest", endpointId: "default" });
		// Aliases are single-segment; a @ segment can never be a Project id.
		expect(parseRoute("/@latest/stem")).toEqual({ kind: "launcher" });
		// Alias names follow the Project-id charset (minus the sigil).
		expect(parseRoute("/@BAD")).toEqual({ kind: "launcher" });
		expect(parseRoute("/@")).toEqual({ kind: "launcher" });
		expect(parseRoute(aliasPath("latest"))).toEqual({ kind: "alias", alias: "latest", endpointId: "default" });
		expect(aliasPath("latest")).toBe("/@latest");
		expect(aliasPath("latest", "bar")).toBe("/@bar/@latest");
		expect(parseRoute("/@bar/@latest")).toEqual({ kind: "alias", alias: "latest", endpointId: "bar" });
	});

	it("parses an endpoint prefix for a non-default daemon (ADR 18)", () => {
		expect(parseRoute("/@bar/myproj")).toEqual({
			kind: "project",
			endpointId: "bar",
			projectId: "myproj",
		});
		expect(parseRoute("/@bar/myproj/a/b")).toEqual({
			kind: "session",
			endpointId: "bar",
			projectId: "myproj",
			stem: "a/b",
		});
		// `@latest` stays an alias on the default endpoint: it is the one bare `@` route.
		expect(parseRoute("/@latest")).toEqual({ kind: "alias", alias: "latest", endpointId: "default" });
		// An endpoint id may not claim the alias name, and must be a valid
		// segment; anything else falls back rather than addressing a daemon the
		// client cannot name.
		expect(parseRoute("/@latest/myproj")).toEqual({ kind: "launcher" });
		expect(parseRoute("/@bad id/myproj")).toEqual({ kind: "launcher" });
		// A bare `@x` is an alias on the default endpoint, never an endpoint by
		// itself: an endpoint route always carries the Project or alias it addresses.
		expect(parseRoute("/@bar")).toEqual({ kind: "alias", alias: "bar", endpointId: "default" });
		// The alias namespace never names a Project: a scoped alias must be the only
		// segment after the endpoint, and an extra one is unrepresentable rather
		// than a Project id beginning with `@`.
		expect(parseRoute("/@bar/@latest/extra")).toEqual({ kind: "launcher" });
		expect(parseRoute("/@bar/@latest/proj/stem")).toEqual({ kind: "launcher" });
		// Only the Project segment is barred from `@`; a Session stem may begin
		// with it.
		expect(parseRoute("/@bar/myproj/@latest")).toEqual({
			kind: "session",
			endpointId: "bar",
			projectId: "myproj",
			stem: "@latest",
		});
		expect(parseRoute("/@bar/myproj/a/@stem")).toEqual({
			kind: "session",
			endpointId: "bar",
			projectId: "myproj",
			stem: "a/@stem",
		});
	});

	it("round-trips through the path builders", () => {
		expect(parseRoute(projectPath("default", "my proj"))).toEqual({
			kind: "project",
			endpointId: "default",
			projectId: "my proj",
		});
		expect(parseRoute(sessionPath("default", "myproj", "a/b c"))).toEqual({
			kind: "session",
			endpointId: "default",
			projectId: "myproj",
			stem: "a/b c",
		});
		expect(launcherPath()).toBe("/");
		// The default endpoint keeps bare routes, so existing links stay valid.
		expect(projectPath("default", "myproj")).toBe("/myproj");
		expect(sessionPath("bar", "myproj", "a/b")).toBe("/@bar/myproj/a/b");
		expect(parseRoute(sessionPath("bar", "my proj", "a/b c"))).toEqual({
			kind: "session",
			endpointId: "bar",
			projectId: "my proj",
			stem: "a/b c",
		});
	});
});
