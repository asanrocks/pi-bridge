// Endpoint registry (ADR 18): one app, several daemons.
//
// The registry is client configuration — localStorage, not daemon state. These
// tests pin the rules that keep it safe: the page's own daemon is always
// present and implicit, ids are route segments, only absolute ws/wss URLs are
// accepted, and two daemons can serve the same Project name because the address
// carries the endpoint.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_ENDPOINT_ID,
	endpointDisplayName,
	endpointSocketUrl,
	findEndpoint,
	isValidEndpointId,
	loadEndpoints,
	removeEndpoint,
	saveEndpoint,
} from "./endpoints.ts";

/** Minimal localStorage so this test runs in the Node environment. */
function stubStorage(): void {
	const map = new Map<string, string>();
	(globalThis as unknown as { localStorage: Storage }).localStorage = {
		getItem: (key: string) => map.get(key) ?? null,
		setItem: (key: string, value: string) => void map.set(key, value),
		removeItem: (key: string) => void map.delete(key),
		clear: () => map.clear(),
		key: (index: number) => [...map.keys()][index] ?? null,
		get length() {
			return map.size;
		},
	} as Storage;
}

describe("endpoints", () => {
	beforeEach(() => {
		stubStorage();
		(globalThis as unknown as { window: unknown }).window = {
			location: { protocol: "http:", host: "localhost:33334" },
		};
	});

	afterEach(() => {
		delete (globalThis as unknown as { localStorage?: Storage }).localStorage;
	});

	it("always lists the page's own daemon first", () => {
		const endpoints = loadEndpoints();
		expect(endpoints).toHaveLength(1);
		expect(endpoints[0]).toEqual({ id: DEFAULT_ENDPOINT_ID, label: "this daemon", url: "" });
		// Its socket URL is the page origin, so a same-origin daemon needs no
		// configuration at all.
		expect(endpointSocketUrl(endpoints[0]!)).toBe("ws://localhost:33334");
	});

	it("saves, finds, and forgets another daemon", () => {
		expect(saveEndpoint({ id: "bar", label: "bar host", url: "ws://bar:33334" })).toEqual({ ok: true });
		const bar = findEndpoint("bar");
		expect(bar).toMatchObject({ id: "bar", label: "bar host" });
		expect(endpointSocketUrl(bar!)).toBe("ws://bar:33334/");
		expect(endpointDisplayName(bar!)).toBe("bar host");

		removeEndpoint("bar");
		expect(findEndpoint("bar")).toBeNull();
		expect(loadEndpoints()).toHaveLength(1);
	});

	it("replaces an existing entry instead of duplicating it", () => {
		saveEndpoint({ id: "bar", label: "", url: "ws://bar:33334" });
		saveEndpoint({ id: "bar", label: "renamed", url: "ws://bar:33335" });
		const bars = loadEndpoints().filter((endpoint) => endpoint.id === "bar");
		expect(bars).toHaveLength(1);
		expect(bars[0]?.label).toBe("renamed");
	});

	it("rejects ids that cannot be a route segment and names the alias", () => {
		expect(isValidEndpointId("bar")).toBe(true);
		expect(isValidEndpointId("work-2.example")).toBe(true);
		expect(isValidEndpointId("latest")).toBe(false);
		expect(isValidEndpointId("@bar")).toBe(false);
		expect(isValidEndpointId("bad id")).toBe(false);
		expect(isValidEndpointId("")).toBe(false);
		expect(saveEndpoint({ id: "latest", label: "", url: "ws://x:1" }).ok).toBe(false);
	});

	it("rejects a URL that is not ws:// or wss://", () => {
		expect(saveEndpoint({ id: "bar", label: "", url: "http://bar:33334" }).ok).toBe(false);
		expect(saveEndpoint({ id: "bar", label: "", url: "bar:33334" }).ok).toBe(false);
		expect(saveEndpoint({ id: "bar", label: "", url: "wss://bar.example/ws" }).ok).toBe(true);
	});

	it("cannot reassign or remove the default endpoint", () => {
		saveEndpoint({ id: DEFAULT_ENDPOINT_ID, label: "elsewhere", url: "ws://elsewhere:1" });
		const endpoints = loadEndpoints();
		expect(endpoints.filter((endpoint) => endpoint.id === DEFAULT_ENDPOINT_ID)).toHaveLength(1);
		expect(endpoints[0]?.url).toBe("");

		removeEndpoint(DEFAULT_ENDPOINT_ID);
		expect(loadEndpoints()).toHaveLength(1);
	});

	it("survives unreadable storage (private mode)", () => {
		(globalThis as unknown as { localStorage: Storage }).localStorage = {
			getItem: () => {
				throw new Error("denied");
			},
		} as unknown as Storage;
		// The default endpoint is synthesized, so a broken profile still reaches
		// the daemon that served the app.
		expect(loadEndpoints().map((endpoint) => endpoint.id)).toEqual([DEFAULT_ENDPOINT_ID]);
	});
});
