// ============================================================================
// summary — tool-action presentation: collapsed summary, full header, and kind.
//
// Pure mapping from the wire tool name/arguments to the row's identifier and
// hue. The renderer and the projection share these; a new tool is one edit.
// ============================================================================

import { isAgentTool } from "../core/agent-contract.ts";
import type { JsonValue, ToolCallBlock } from "../core/document/contract.ts";
import { applyPatchInput, extractApplyPatchPaths } from "./apply-patch.ts";
import type { ActionHue, ActionKind } from "./contract.ts";
import { displayAgentPath, displayPath } from "./paths.ts";

// ============================================================================
// Action summaries
// ============================================================================

/** Resource files that get a compact "read resource" summary (TUI parity). */
const COMPACT_RESOURCE_FILE_NAMES = new Set(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);

interface CompactReadClass {
	kind: "skill" | "resource";
	label: string;
}

/**
 * Compact classification for reads (TUI parity): SKILL.md files summarize as
 * their skill folder; agent-resource files (AGENTS.md, CLAUDE.md, …) as
 * "read resource <path>". The TUI's pi-docs classification (README.md/
 * docs/* under pi's own package root) needs daemon-side knowledge of the
 * installation path and is deferred until that rides the wire.
 */
function classifyReadPath(rawPath: string, cwd: string): CompactReadClass | null {
	const abs = rawPath.startsWith("/") ? rawPath : `${cwd.replace(/\/$/, "")}/${rawPath}`;
	const parts = abs.split("/");
	const fileName = parts[parts.length - 1] || rawPath;
	if (fileName === "SKILL.md") {
		return { kind: "skill", label: parts[parts.length - 2] || fileName };
	}
	if (COMPACT_RESOURCE_FILE_NAMES.has(fileName)) {
		return { kind: "resource", label: displayPath(abs, cwd) };
	}
	return null;
}

/**
 * Build a human-readable summary for a tool call, given its name and arguments.
 * Exported so the web UI can use it with live (store-direct) argument data
 * instead of relying on the (possibly stale) ViewModel snapshot.
 * @param cwd - optional instance cwd to produce project-relative paths
 */
export function makeActionSummary(name: string, args: JsonValue | null, cwd?: string | null): string {
	const recArgs: Record<string, unknown> | null =
		args !== null && typeof args === "object" ? (args as Record<string, unknown>) : null;

	switch (name) {
		case "read": {
			const path = recArgs ? ((recArgs.path as string) ?? (recArgs.filePath as string)) : null;
			const display = path && cwd ? path.split("/").pop() || path : path;
			const offset = recArgs ? (recArgs.offset as number | undefined) : undefined;
			const limit = recArgs ? (recArgs.limit as number | undefined) : undefined;
			const lineRange =
				offset !== undefined ? ` L${offset}${limit !== undefined ? `-${offset + limit - 1}` : ""}` : "";
			if (path && cwd) {
				const cls = classifyReadPath(path, cwd);
				if (cls) {
					return cls.kind === "skill"
						? `[skill] ${cls.label}${lineRange}`
						: `read ${cls.kind} ${cls.label}${lineRange}`;
				}
			}
			return display ? `${name}: ${display}${lineRange}` : name;
		}
		case "edit":
		case "write": {
			const path = recArgs ? ((recArgs.path as string) ?? (recArgs.filePath as string)) : null;
			const display = path && cwd ? path.split("/").pop() || path : path;
			return display ? `${name}: ${display}` : name;
		}
		case "bash":
		case "powershell": {
			const cmd = recArgs ? (recArgs.command as string) : null;
			return cmd ? `${name}: ${cmd}` : name;
		}
		case "apply_patch": {
			const input = applyPatchInput(args);
			const paths = input !== null ? extractApplyPatchPaths(input) : [];
			if (paths.length === 0) return name;
			const first = paths[0].split("/").pop() || paths[0];
			return paths.length === 1 ? `patch: ${first}` : `patch: ${first} +${paths.length - 1}`;
		}
		case "glob": {
			const pattern = recArgs ? (recArgs.pattern as string) : null;
			return pattern ? `glob: ${pattern}` : "glob";
		}
		case "grep": {
			const query = recArgs ? ((recArgs.query as string) ?? (recArgs.pattern as string)) : null;
			return query ? `grep: ${query}` : "grep";
		}
		// Agent control: the row names what was done to whom. The card body
		// (AgentToolCardBody) renders the call and its reply in readable form.
		case "spawn_agent": {
			const taskName = recArgs ? (recArgs.task_name as string | undefined) : undefined;
			return taskName ? `spawn: ${taskName}` : name;
		}
		case "send_message":
		case "followup_task":
		case "interrupt_agent": {
			const target = recArgs ? (recArgs.target as string | undefined) : undefined;
			// A target is a tree path, not a storage address: the row names the
			// agent the way a person reads it (`lead`, `a / b`).
			return target ? `${name}: ${displayAgentPath(target)}` : name;
		}
		case "wait_agent": {
			const timeout = recArgs ? (recArgs.timeout_ms as number | undefined) : undefined;
			// The default lives in the host; the projection names only what was asked.
			return timeout === undefined ? "wait_agent" : `wait_agent: ${Math.round(timeout / 1000)}s`;
		}
		case "list_agents": {
			const prefix = recArgs ? (recArgs.path_prefix as string | undefined) : undefined;
			return prefix ? `list_agents: ${displayAgentPath(prefix)}` : "list_agents";
		}
		default: {
			// First argument value, truncated
			if (recArgs) {
				const firstVal = Object.values(recArgs)[0];
				if (typeof firstVal === "string") {
					return firstVal.length > 60 ? `${name} ${firstVal.slice(0, 57)}...` : `${name} ${firstVal}`;
				}
			}
			return name;
		}
	}
}

export function buildActionSummary(block: ToolCallBlock): string {
	return makeActionSummary(block.name, block.arguments);
}

/**
 * The full-form identifier for a tool call — the counterpart of
 * makeActionSummary. The collapsed tinted row abbreviates for scannability
 * (basename, single line); the expanded card restores the full truth:
 * cwd-relative full paths (with the read line range), the entire bash
 * command (all lines). Not length-capped. Returns null while the
 * identifier argument has not streamed yet.
 */
export function makeActionHeader(name: string, args: JsonValue | null, cwd?: string | null): string | null {
	const recArgs: Record<string, unknown> | null =
		args !== null && typeof args === "object" ? (args as Record<string, unknown>) : null;

	switch (name) {
		case "read": {
			const path = recArgs ? ((recArgs.path as string) ?? (recArgs.filePath as string)) : null;
			if (!path) return null;
			const offset = recArgs ? (recArgs.offset as number | undefined) : undefined;
			const limit = recArgs ? (recArgs.limit as number | undefined) : undefined;
			const range = offset !== undefined ? `:${offset}${limit !== undefined ? `-${offset + limit - 1}` : ""}` : "";
			return `${displayPath(path, cwd ?? null)}${range}`;
		}
		case "edit":
		case "write": {
			const path = recArgs ? ((recArgs.path as string) ?? (recArgs.filePath as string)) : null;
			return path ? displayPath(path, cwd ?? null) : null;
		}
		case "bash":
		case "powershell": {
			const cmd = recArgs ? (recArgs.command as string) : null;
			return cmd ? cmd : null;
		}
		case "apply_patch": {
			const input = applyPatchInput(args);
			if (input === null) return null;
			const paths = extractApplyPatchPaths(input);
			if (paths.length === 0) return null;
			return paths.map((p) => displayPath(p, cwd ?? null)).join(", ");
		}
		case "grep": {
			const pattern = recArgs ? ((recArgs.pattern as string) ?? (recArgs.query as string)) : null;
			if (pattern === null || pattern === undefined) return null;
			const path = recArgs ? (recArgs.path as string | undefined) : undefined;
			const glob = recArgs ? (recArgs.glob as string | undefined) : undefined;
			const limit = recArgs ? (recArgs.limit as number | undefined) : undefined;
			let text = `/${pattern}/ in ${path ? displayPath(path, cwd ?? null) : "."}`;
			if (glob) text += ` (${glob})`;
			if (limit !== undefined) text += ` limit ${limit}`;
			return text;
		}
		case "find": {
			const pattern = recArgs ? (recArgs.pattern as string | undefined) : undefined;
			if (pattern === undefined || pattern === null) return null;
			const path = recArgs ? (recArgs.path as string | undefined) : undefined;
			const limit = recArgs ? (recArgs.limit as number | undefined) : undefined;
			let text = `${pattern} in ${path ? displayPath(path, cwd ?? null) : "."}`;
			if (limit !== undefined) text += ` limit ${limit}`;
			return text;
		}
		case "ls": {
			const path = recArgs ? (recArgs.path as string | undefined) : undefined;
			const limit = recArgs ? (recArgs.limit as number | undefined) : undefined;
			let text = `ls ${path ? displayPath(path, cwd ?? null) : "."}`;
			if (limit !== undefined) text += ` limit ${limit}`;
			return text;
		}
		default: {
			if (recArgs) {
				const firstVal = Object.values(recArgs)[0];
				if (typeof firstVal === "string" && firstVal) return firstVal;
			}
			return null;
		}
	}
}

// ============================================================================
// Sibling pager (user messages only)
// ============================================================================

// ---------------------------------------------------------------------------
// Action kind — pure mapping from tool name to the visual kind used by the
// renderer to tint the action's tinted row. The tinted row's hue carries the kind;
// status is not surfaced as color (the agent self-corrects, and the
// turn-header timing already signals in-flight work). Read-like tools
// (grep/find/ls/glob) share the bland read hue so they recede; unknown
// tools also default to read so nothing un-elevated pops.
// ---------------------------------------------------------------------------

/** Kind hue — the color group a kind maps to. edit + write share the
 * mutate hue (file mutation); the label/details still distinguish them,
 * only the tinted row hue merges. This is the single source of truth for the
 * row strip/tint and the group legend dots. */

/** The collaboration surface's tool names come from the shared contract; they
 * share one hue with the mail rows they produce, so a send and its reply read as
 * one exchange: which is which comes from the label (`spawn: scout` vs
 * `scout · Final answer`). */
export function kindForTool(name: string): ActionKind {
	if (isAgentTool(name)) return "agent";
	switch (name) {
		case "bash":
		case "powershell":
			return "bash";
		case "write":
			return "write";
		case "edit":
		case "apply_patch":
			return "edit";
		case "read":
		case "grep":
		case "find":
		case "ls":
		case "glob":
			return "read";
		default:
			return "read";
	}
}

/** Map a kind to its color group. edit/write → mutate. */
export function kindHue(kind: ActionKind): ActionHue {
	switch (kind) {
		case "edit":
		case "write":
			return "mutate";
		case "bash":
			return "bash";
		case "think":
			return "think";
		case "read":
			return "read";
		case "agent":
			return "agent";
	}
}
