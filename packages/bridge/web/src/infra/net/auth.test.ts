// Auth fragment parsing and credential storage. The fragment stays out of
// server requests and is stripped from the address bar after capture.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	forgetRememberedPassword,
	parseAuthFragment,
	readRememberedPassword,
	rememberPassword,
	takeAuthPasswordFromUrl,
} from "./auth.ts";

describe("auth magic URL fragment", () => {
	it("extracts the password and leaves other hash parameters", () => {
		expect(parseAuthFragment("#auth=secret")).toEqual({ password: "secret", hash: "" });
		expect(parseAuthFragment("#auth=a%20b%26c")).toEqual({ password: "a b&c", hash: "" });
		expect(parseAuthFragment("#keep=1&auth=secret")).toEqual({ password: "secret", hash: "#keep=1" });
		expect(parseAuthFragment("#other=1")).toEqual({ password: null, hash: "#other=1" });
		expect(parseAuthFragment("")).toEqual({ password: null, hash: "" });
	});

	it("cleans the auth fragment from the address bar", () => {
		const replaceState = vi.fn();
		const g = globalThis as unknown as {
			window?: { location: { hash: string; pathname: string; search: string }; history: { replaceState: unknown } };
		};
		g.window = {
			location: { hash: "#auth=secret", pathname: "/proj/stem", search: "?x=1" },
			history: { replaceState },
		};
		try {
			expect(takeAuthPasswordFromUrl()).toBe("secret");
			expect(replaceState).toHaveBeenCalledWith(null, "", "/proj/stem?x=1");
		} finally {
			delete g.window;
		}
	});
});

describe("remembered password", () => {
	const g = globalThis as unknown as { localStorage?: unknown };

	afterEach(() => {
		delete g.localStorage;
	});

	it("stores, reads, and forgets the password", () => {
		const store = new Map<string, string>();
		g.localStorage = {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
			removeItem: (key: string) => void store.delete(key),
		};
		expect(readRememberedPassword()).toBeNull();
		rememberPassword("secret");
		expect(readRememberedPassword()).toBe("secret");
		forgetRememberedPassword();
		expect(readRememberedPassword()).toBeNull();
	});
});
