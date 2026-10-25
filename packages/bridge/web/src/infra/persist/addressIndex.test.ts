// addressIndex unit tests — the `(endpoint, Project, stem) → sessionId` map is
// how a cold load finds its cache cursor (ADR 09) and why two daemons cannot
// borrow each other's (ADR 18).

import { beforeEach, describe, expect, it } from "vitest";
import { lookupSessionId, rememberAddress } from "./addressIndex.ts";

const storage = new Map<string, string>();

beforeEach(() => {
	storage.clear();
	(globalThis as unknown as { localStorage: unknown }).localStorage = {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key),
	};
});

describe("addressIndex", () => {
	it("records and looks up one address per endpoint", () => {
		rememberAddress("default", "proj", "s", "sid-a");
		rememberAddress("remote", "proj", "s", "sid-b");

		expect(lookupSessionId("default", "proj", "s")).toBe("sid-a");
		expect(lookupSessionId("remote", "proj", "s")).toBe("sid-b");
	});

	it("keeps equal Session ids in different Projects apart", () => {
		rememberAddress("default", "one", "s", "sid");
		rememberAddress("default", "two", "s", "sid");

		expect(lookupSessionId("default", "one", "s")).toBe("sid");
		expect(lookupSessionId("default", "two", "s")).toBe("sid");
		expect(lookupSessionId("default", "three", "s")).toBeUndefined();
	});

	it("records nothing for a row without a durable id", () => {
		rememberAddress("default", "proj", "s", undefined);
		expect(lookupSessionId("default", "proj", "s")).toBeUndefined();
	});
});
