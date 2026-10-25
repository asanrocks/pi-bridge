import { afterEach, describe, expect, it, vi } from "vitest";
import { homeModelKey, loadHomeModelChoice, saveHomeModelChoice } from "./homeModelChoice.ts";

afterEach(() => vi.unstubAllGlobals());

describe("homeModelChoice", () => {
	it("scopes the key by endpoint and Project", () => {
		expect(homeModelKey("a", "proj")).not.toBe(homeModelKey("b", "proj"));
	});

	it("keeps equal Project names on two endpoints independent", () => {
		const storage = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		});

		saveHomeModelChoice("a", "proj", { provider: "one", modelId: "model-a" });
		saveHomeModelChoice("b", "proj", { provider: "two", modelId: "model-b" });

		expect(loadHomeModelChoice("a", "proj")).toEqual({ provider: "one", modelId: "model-a" });
		expect(loadHomeModelChoice("b", "proj")).toEqual({ provider: "two", modelId: "model-b" });
	});
});
