// reviewOrder — the review list's order and its histogram scale. Pure
// functions, hand-built inputs.

import { describe, expect, it } from "vitest";
import type { GitDiffFileStat } from "../../../../src/model/index.ts";
import { reviewChurn, reviewScale, sortReviewFiles } from "./reviewOrder.ts";

function file(
	path: string,
	additions: number,
	deletions: number,
	extra: Partial<GitDiffFileStat> = {},
): GitDiffFileStat {
	return { path, status: "modified", additions, deletions, binary: false, ...extra };
}

describe("reviewChurn", () => {
	it("counts both sides", () => {
		expect(reviewChurn(file("a.ts", 3, 4))).toBe(7);
	});
});

describe("sortReviewFiles", () => {
	it("passes git's path order through untouched", () => {
		const files = [file("a.ts", 1, 0), file("b.ts", 90, 0)];
		expect(sortReviewFiles(files, "path")).toBe(files);
	});

	it("puts the largest churn first, ties by path", () => {
		const files = [file("a.ts", 1, 1), file("b.ts", 40, 0), file("c.ts", 2, 0)];
		expect(sortReviewFiles(files, "changes").map((f) => f.path)).toEqual(["b.ts", "a.ts", "c.ts"]);
		const tie = [file("z.ts", 1, 0), file("a.ts", 0, 1)];
		expect(sortReviewFiles(tie, "changes").map((f) => f.path)).toEqual(["a.ts", "z.ts"]);
	});

	it("ranks a counted untracked file with the added ones", () => {
		const files = [file("a.ts", 5, 0), file("new.ts", 12, 0, { status: "added", untracked: true })];
		expect(sortReviewFiles(files, "changes")[0]?.path).toBe("new.ts");
	});
});

describe("reviewScale", () => {
	it("is the largest churn in the list", () => {
		expect(reviewScale([file("a.ts", 1, 1), file("b.ts", 30, 4)])).toBe(34);
	});

	it("is 1 for an empty list, so no width divides by zero", () => {
		expect(reviewScale([])).toBe(1);
		expect(reviewScale([file("a.ts", 0, 0)])).toBe(1);
	});
});
