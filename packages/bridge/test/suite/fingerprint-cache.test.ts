// ADR 17 cost model: a cold Activation hashes every sealed representation and
// link. Idle collection makes a revisit pay it again, so the derived chain is
// cached per unchanged session file. These tests pin the validation: an
// untouched file reuses the chain, a changed file does not, and a mismatched
// history is never adopted.

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PrefixFingerprint, RepresentationFingerprint, SealedEntryReference } from "../../src/core/index.ts";
import {
	clearFingerprintChains,
	rememberFingerprintChain,
	seedFingerprintChain,
} from "../../src/host/fingerprint-cache.ts";
import { createBridgeHarness } from "./harness.ts";

const FIXTURE_URL = new URL("../fixtures/aborted-turn.jsonl", import.meta.url);

describe("fingerprint chain cache", () => {
	it("reuses the chain for an unchanged session file and rejects a changed one", async () => {
		clearFingerprintChains();
		const first = await createBridgeHarness({ fixturePath: FIXTURE_URL.pathname });
		await first.manager.persistence.drain();
		const cold = first.manager.persistence.stats().representationHashes;
		expect(cold).toBeGreaterThan(0);
		const references = await first.manager.persistence.references();

		// The same file, opened again: the chain is adopted, so nothing is hashed.
		const warm = await first.createManagerFor(first.sessionManager.getSessionFile() as string);
		await warm.persistence.drain();
		expect(warm.persistence.stats().representationHashes).toBe(0);
		expect(warm.persistence.stats().prefixRecomputations).toBe(0);
		expect((await warm.persistence.references()).map((reference) => reference.id)).toEqual(
			references.map((reference) => reference.id),
		);

		// A file that changed since it was hashed cannot reuse the chain: the
		// cache is validated at open time, against the file's size and mtime.
		appendFileSync(first.sessionManager.getSessionFile() as string, "\n");
		const changed = await first.createManagerFor(first.sessionManager.getSessionFile() as string);
		await changed.persistence.drain();
		expect(changed.persistence.stats().representationHashes).toBeGreaterThan(0);

		first.cleanup();
	});

	it("never adopts a chain for a different entry list", async () => {
		clearFingerprintChains();
		const file = mkdtempSync(join(tmpdir(), "pi-bridge-chain-"));
		const sessionFile = join(file, "session.jsonl");
		writeFileSync(sessionFile, "{}\n");
		const reference = (id: string, ord: number): SealedEntryReference => ({
			id,
			kind: "message",
			role: "user",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			state: "sealed",
			ord,
			representation: "r" as RepresentationFingerprint,
			prefix: "p" as PrefixFingerprint,
		});
		const chain = [reference("a", 0), reference("b", 1)];
		rememberFingerprintChain("s", sessionFile, chain);
		expect(seedFingerprintChain("s", sessionFile, 2, "b")).toHaveLength(2);
		// A grown history, a different tail, or another session id miss.
		expect(seedFingerprintChain("s", sessionFile, 3, "c")).toBeNull();
		expect(seedFingerprintChain("s", sessionFile, 2, "c")).toBeNull();
		expect(seedFingerprintChain("other", sessionFile, 2, "b")).toBeNull();
		rmSync(file, { recursive: true, force: true });
	});
});
