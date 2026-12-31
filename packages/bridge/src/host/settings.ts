// ============================================================================
// Bridge settings — a small, bridge-owned preferences file beside pi's
// settings.json (ADR 15). pi preserves unknown keys in its own file but
// exposes no setter for a bridge-only key, so bridge owns its file rather
// than writing an unofficial key into pi's.
//
// Location: <agentDir>/bridge/settings.json
// ============================================================================

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const BRIDGE_SETTINGS_DIR = "bridge";
export const BRIDGE_SETTINGS_FILE = "settings.json";

export interface BridgeSettings {
	/** Canonical `provider/modelId` minimatch patterns selecting the picker's
	 * "normal" tier (model-visibility.ts). Absent or empty = every catalogue
	 * model is normal, so nothing folds. */
	visibleModels?: string[];
}

export function bridgeSettingsPath(agentDir: string): string {
	return join(agentDir, BRIDGE_SETTINGS_DIR, BRIDGE_SETTINGS_FILE);
}

/** The Daemon and each Worker read only the settings they own. */
function readSettingsFile(agentDir: string): Record<string, unknown> {
	const path = bridgeSettingsPath(agentDir);
	if (!existsSync(path)) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		return parsed as Record<string, unknown>;
	} catch {
		// Malformed JSON or an unreadable file: treat as "no preferences".
		return {};
	}
}

/** Resolve the Daemon's mount once, including the trailing slash. The same
 * literal goes into HTML, HTTP paths and the WebSocket upgrade check. */
export function resolveBasePath(agentDir: string, override?: string): string {
	const path = override ?? readSettingsFile(agentDir).basePath;
	if (path === undefined || path === "/") return "/";
	// CLI and settings are external input. Only unreserved URL characters
	// survive verbatim in every representation, and dot segments normalize away.
	if (
		typeof path !== "string" ||
		!/^\/(?:[a-zA-Z0-9._~-]+\/)*[a-zA-Z0-9._~-]+\/?$/.test(path) ||
		path.split("/").some((segment) => segment === "." || segment === "..")
	) {
		const source = override === undefined ? `basePath in ${bridgeSettingsPath(agentDir)}` : "--base-path";
		throw new Error(`Invalid ${source}: expected / or a path like /tools/pi with unreserved URL characters`);
	}
	return path.endsWith("/") ? path : `${path}/`;
}

/** Worker preferences are optional. Ignore unknown fields and non-string patterns. */
export function readBridgeSettings(agentDir: string): BridgeSettings {
	const { visibleModels } = readSettingsFile(agentDir);
	return Array.isArray(visibleModels)
		? { visibleModels: visibleModels.filter((pattern): pattern is string => typeof pattern === "string") }
		: {};
}
