// ============================================================================
// formatGroupSummary — categorizes a list of actions into a compact
// collapsed label grouped by tool kind. Categories appear in a fixed
// precedence order that matches the group's hue dots (edit+write
// collapse to the mutate hue):
//   git > agent calls > edit > write > bash-hue > read
//   git: ae02c151 · 2 agent calls · edit: a.ts, b.ts, c.ts · run 2 tools · read 3 files
// Only edit/write carry file names — the named outcomes of the group, listed
// together under one "edit:" category (edit vs write stays visible in the
// expanded action rows and card headers); mid-turn inline git stamps (host/git-stamps.md)
// surface as a "git:" hash list first — the highest-precedence category;
// the collaboration tools count as "N agent calls" because an exchange is what
// the reader is following, not one more tool run; every other tool (bash, grep, …)
// is a count under "run N tools", so the header needs no arguments beyond
// edit/write paths. Thinking actions are not summarized — the header surfaces
// tool actions only — except when thinking is all a group holds, where a
// bare "think" keeps the collapsed row readable.
// ============================================================================

import { isAgentTool } from "../../../../src/core/agent-contract.ts";

/** Per-action data extracted from live store args. */
export interface ActionSummaryItem {
	toolName: string;
	/** Path basename for edit/write tools (null if unknown). */
	basename: string | null;
}

/** Identity slice formatGroupSummary needs from a git stamp. */
export interface GitSummaryItem {
	commit: string | null;
	branch: string | null;
}

/** Short label for one observed identity: the 8-char commit hash, else the
 * branch (unborn HEAD), else "?". */
function gitMarkLabel(item: GitSummaryItem): string {
	if (item.commit) return item.commit.slice(0, 8);
	if (item.branch) return item.branch;
	return "?";
}

/** "git: ae02c151, 9f2b01c4 +1" — deduped by identity key, truncated. */
function formatGitGroup(items: GitSummaryItem[]): string | null {
	if (items.length === 0) return null;
	const seen = new Set<string>();
	const labels: string[] = [];
	for (const item of items) {
		const key = `${item.commit ?? ""}|${item.branch ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		labels.push(gitMarkLabel(item));
	}
	const shown = labels.slice(0, 2);
	const rest = labels.length - shown.length;
	if (rest > 0) shown.push(`+${rest}`);
	return `git: ${shown.join(", ")}`;
}

/**
 * Build a categorized group label from action items. Each category appears at
 * most once, with dedup and truncation inside it. Edit and write share the
 * "edit:" category — modify-existing vs create-new stays visible in the
 * expanded rows; the collapsed header cares only about which files changed.
 * Mid-run inline git stamps (host/git-stamps.md) surface as a "git:" segment first, before
 * all tool categories.
 */
export function formatGroupSummary(items: ActionSummaryItem[], gitChanges: GitSummaryItem[] = []): string {
	const editMap = new Map<string, number>(); // basename → count
	let readCount = 0;
	let otherToolCount = 0;
	let thinkCount = 0;
	let agentCallCount = 0;

	for (const item of items) {
		const name = item.toolName;
		if (isAgentTool(name)) {
			agentCallCount++;
		} else if (name === "edit" || name === "write" || name === "apply_patch") {
			const key = item.basename ?? "?";
			editMap.set(key, (editMap.get(key) ?? 0) + 1);
		} else if (name === "read") {
			readCount++;
		} else if (name === "thinking") {
			thinkCount++;
		} else {
			// bash, grep, find, ls, glob, unknown tools — counted, not named.
			otherToolCount++;
		}
	}

	const groups: string[] = [];

	// --- git (mid-turn identity transitions — highest precedence) ---
	const gitGroup = formatGitGroup(gitChanges);
	if (gitGroup) groups.push(gitGroup);

	// --- collaboration (an agent call is the exchange itself) ---
	if (agentCallCount > 0) {
		groups.push(`${agentCallCount} agent call${agentCallCount === 1 ? "" : "s"}`);
	}

	// --- edit (edit + write basenames, one list) ---
	const editGroup = formatPathGroup("edit", editMap);
	if (editGroup) groups.push(editGroup);

	// --- other tools ---
	if (otherToolCount > 0) {
		groups.push(`run ${otherToolCount} tool${otherToolCount === 1 ? "" : "s"}`);
	}

	// --- read ---
	if (readCount > 0) {
		groups.push(`read ${readCount} ${readCount === 1 ? "file" : "files"}`);
	}

	// Thinking-only group (thinking followed by text is a common shape):
	// no tool category applies, but the collapsed row must not be a bare
	// triangle — fall back to a minimal "think" label.
	if (groups.length === 0 && thinkCount > 0) {
		return "think";
	}

	return groups.join(" · ");
}

/** "edit: a.ts, b.ts, +1 more" — deduped basenames, truncated to 3. */
function formatPathGroup(label: string, map: Map<string, number>): string | null {
	if (map.size === 0) return null;
	const entries = [...map.keys()].sort();
	const shown = entries.slice(0, 3);
	const rest = entries.length - shown.length;
	if (rest > 0) shown.push(`+${rest} more`);
	return `${label}: ${shown.join(", ")}`;
}
