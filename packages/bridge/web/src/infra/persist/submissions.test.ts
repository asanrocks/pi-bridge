// submissions — durable first-prompt submission records (ADR 17). Unit tests
// over a stubbed localStorage: the record round-trips with its scope and
// revision, corrupt entries are skipped, and the draft-restore rule fills
// only a vacant slot.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	clearSubmission,
	findSubmission,
	loadSubmissions,
	recordSubmission,
	restoreDraftIfVacant,
	type SubmissionRecord,
} from "./submissions.ts";

class MemoryLocalStorage {
	private map = new Map<string, string>();
	get length(): number {
		return this.map.size;
	}
	key(index: number): string | null {
		return [...this.map.keys()][index] ?? null;
	}
	getItem(key: string): string | null {
		return this.map.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		this.map.set(key, value);
	}
	removeItem(key: string): void {
		this.map.delete(key);
	}
}

let storage: MemoryLocalStorage;

beforeEach(() => {
	storage = new MemoryLocalStorage();
	(globalThis as { localStorage?: unknown }).localStorage = storage;
});

afterEach(() => {
	delete (globalThis as { localStorage?: unknown }).localStorage;
});

const record = (overrides: Partial<SubmissionRecord> = {}): SubmissionRecord => ({
	operationId: "op-1",
	projectId: "p",
	scope: "p:p",
	text: "hello",
	submittedAt: 1,
	...overrides,
});

describe("submission records (ADR 17)", () => {
	it("round-trips a record and lists submissions oldest first", () => {
		recordSubmission(record({ operationId: "op-b", submittedAt: 2 }));
		recordSubmission(record({ operationId: "op-a", submittedAt: 1 }));
		expect(loadSubmissions().map((r) => r.operationId)).toEqual(["op-a", "op-b"]);
		expect(findSubmission("op-a")).toMatchObject({ text: "hello", scope: "p:p" });
	});

	it("skips unparseable and malformed entries without wedging the loop", () => {
		recordSubmission(record({ operationId: "op-good" }));
		storage.setItem("pi-bridge:submission:op-corrupt", "{not json");
		storage.setItem("pi-bridge:submission:op-shapeless", JSON.stringify({ hello: "world" }));
		expect(loadSubmissions().map((r) => r.operationId)).toEqual(["op-good"]);
		expect(findSubmission("op-corrupt")).toBeNull();
	});

	it("clears one record without touching others", () => {
		recordSubmission(record({ operationId: "op-1" }));
		recordSubmission(record({ operationId: "op-2", submittedAt: 2 }));
		clearSubmission("op-1");
		expect(loadSubmissions().map((r) => r.operationId)).toEqual(["op-2"]);
	});

	it("restores the submitted text only into a vacant draft slot", () => {
		// Vacant (absent or empty): the submitted text returns.
		expect(restoreDraftIfVacant(record())).toBe(true);
		expect(storage.getItem("pi-bridge:draft:p:p")).toBe("hello");

		storage.removeItem("pi-bridge:draft:p:p");
		storage.setItem("pi-bridge:draft:p:p", "");
		expect(restoreDraftIfVacant(record())).toBe(true);

		// Newer work stands: never overwrite it with the older text.
		storage.setItem("pi-bridge:draft:p:p", "newer work");
		expect(restoreDraftIfVacant(record())).toBe(false);
		expect(storage.getItem("pi-bridge:draft:p:p")).toBe("newer work");
	});
});
