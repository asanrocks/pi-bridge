// ============================================================================
// agent-mail — inter-agent mail as the ViewModel shows it.
//
// A custom message whose details carry an agent envelope is conversation the
// human can audit. It is classified by that structured data, never by parsing
// the body. The envelope's transport header is stripped so the browser shows
// only what the sender wrote.
// ============================================================================

import type { Entry } from "../core/document/contract.ts";

/** The text a custom message carries: pi allows string content or blocks, and
 * only text blocks are conversation. */
export function customMessageText(entry: Entry): string {
	if (entry.kind !== "custom_message") return "";
	return (entry.content ?? [])
		.filter((content) => content.type === "text")
		.map((content) => content.text)
		.join("\n");
}

/** The envelope's payload: what the sender wrote, without the transport header.
 * The body is `Message Type`/`Task name`/`Sender` lines followed by
 * `Payload:` and the payload, so the cut is at the first header separator.
 * Header lines are single-line by construction (a kind name and two paths), so
 * a payload containing the same words cannot be cut in the wrong place. A body
 * without the marker — an older entry, or a payload this bridge did not build —
 * is returned whole rather than dropped. */
export function mailPayload(text: string): string {
	const start = text.indexOf("\nPayload:\n");
	if (start !== -1) return text.slice(start + "\nPayload:\n".length);
	if (text.startsWith("Payload:\n")) return text.slice("Payload:\n".length);
	return text;
}
