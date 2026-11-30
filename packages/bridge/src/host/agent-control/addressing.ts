// ============================================================================
// Agent addressing — the canonical task path grammar and what a reference to
// one may mean.
//
// Codex addresses agents by task path, not by display name: `/root` is the tree
// root, and a child's path is the slash-joined task names below it. A reference
// is either a thread id or a path — absolute, or relative to the caller — and
// every path is validated before any lookup, so a malformed reference fails
// identically in every tool. There is no bare-name search: `task_3` from
// `/root/task1` means `/root/task1/task_3` and nothing else, so an ambiguous
// reference fails instead of reaching the wrong agent.
// ============================================================================

export const ROOT_PATH = "/root";

/** Codex's `AgentPath::resolve`: an absolute path stands as written, anything
 * else is relative to the caller. Validation runs before any lookup. */
export function resolveAgentPath(callerPath: string, reference: string): string {
	if (reference === "") throw new Error("agent path must not be empty");
	if (reference.startsWith("/")) {
		validateAbsolutePath(reference);
		return reference;
	}
	if (reference.endsWith("/")) throw new Error("relative agent path must not end with `/`");
	for (const segment of reference.split("/")) validateAgentName(segment);
	return `${callerPath}/${reference}`;
}

/** Codex's `agent_name` rules, so a spawn can never build a path outside the
 * tree and a reference fails with the message the model was trained on. */
export function validateAgentName(name: string): void {
	if (name === "") throw new Error("agent_name must not be empty");
	if (name === "root") throw new Error("agent_name `root` is reserved");
	if (name === "." || name === "..") throw new Error(`agent_name \`${name}\` is reserved`);
	if (name.includes("/")) throw new Error("agent_name must not contain `/`");
	if (!/^[a-z0-9_]+$/.test(name)) {
		throw new Error("agent_name must use only lowercase letters, digits, and underscores");
	}
}

/** Whether the target is a path reference rather than a thread id. Bridge ids
 * are UUIDs, which no agent name may contain, so a hyphen is the id marker. */
export function isPathReference(target: string): boolean {
	return !target.includes("-") && !target.includes(".");
}

/** Codex's prefix rule: the root prefix matches everything; any other prefix
 * matches itself and its descendants, on a segment boundary. */
export function matchesPathPrefix(path: string, prefix: string | undefined): boolean {
	if (prefix === undefined || prefix === ROOT_PATH) return true;
	return path === prefix || path.startsWith(`${prefix}/`);
}

function validateAbsolutePath(path: string): void {
	const stripped = path.slice(1);
	const [root] = stripped.split("/");
	if (root !== "root") throw new Error("absolute agent paths must start with `/root`");
	if (stripped.endsWith("/")) throw new Error("absolute agent path must not end with `/`");
	for (const segment of stripped.split("/").slice(1)) validateAgentName(segment);
}
