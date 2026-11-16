// ============================================================================
// Provider error parsing — recover a structured error from the
// `"<status>: {json}"` string pi-ai composes from provider HTTP errors.
//
// The message is the only channel pi gives the bridge: an error arrives as one
// rendered string. This module is the one place that string is read back into
// a status, a semantic message, and the remaining fields, so the web layer
// never scans provider prose of its own.
// ============================================================================

export interface ParsedProviderError {
	/** HTTP status when the string carried a `<status>:` prefix (e.g. 400). */
	status?: number;
	/** Human-readable error text — the raw `errorMessage` when parsing fails. */
	message: string;
	/** Remaining JSON fields (code, param, type, ...) as loose KV. */
	attrs: Record<string, string>;
}

/**
 * Parse an error string shaped `"<status>: {json}"` (with optional provider
 * prefix, `"<prefix> (<status>): {json}"`). `json.message` becomes the
 * semantic `message`; every other JSON field lands in `attrs`. Any string that
 * does not parse (plain message, truncated JSON, trailing non-JSON lines)
 * yields `{ message: raw, attrs: {} }` — the raw string is the final fallback.
 */
export function parseProviderError(errorMessage: string): ParsedProviderError {
	const fallback: ParsedProviderError = { message: errorMessage, attrs: {} };
	const match = /^(?:.*?\((\d{3})\)|(\d{3})):\s*(\{)/.exec(errorMessage);
	if (!match) return fallback;
	const openBrace = match.index + match[0].length - 1;
	const json = scanJsonObject(errorMessage, openBrace);
	if (json === null) return fallback;
	try {
		const parsed: unknown = JSON.parse(json);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fallback;
		const record = parsed as Record<string, unknown>;
		// OpenAI-standard errors nest the payload under `error`; Volcengine-style
		// gateways return it flat. Unwrap the nested shape so both parse.
		const payload =
			typeof record.error === "object" &&
			record.error !== null &&
			!Array.isArray(record.error) &&
			typeof (record.error as Record<string, unknown>).message === "string"
				? (record.error as Record<string, unknown>)
				: record;
		const message = typeof payload.message === "string" ? payload.message.trim() : "";
		if (message.length === 0) return fallback;
		const attrs: Record<string, string> = {};
		for (const [key, value] of Object.entries(payload)) {
			if (key === "message" || value === undefined) continue;
			attrs[key] = typeof value === "string" ? value : JSON.stringify(value);
		}
		return { status: Number(match[1] ?? match[2]), message, attrs };
	} catch {
		return fallback;
	}
}

/**
 * Scan for the JSON object starting at `start` (the first `{`), tracking
 * string literals (escapes included) so braces inside values do not end the
 * object early. Returns the object text or null when no matching `}` exists.
 */
function scanJsonObject(text: string, start: number): string | null {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return null;
}
