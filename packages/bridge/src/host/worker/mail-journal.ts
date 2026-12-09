// ============================================================================
// Agent mail journal — the durable copy of mail a running recipient took as a
// steer.
//
// Queue-only mail reaches an idle Session as a transcript entry, which is
// already durable. A running recipient takes it as a steer instead, and pi keeps
// a steered message in the process until the turn drains it — so a crash, or a
// Stop that clears the steer queue, could drop an accepted message whose sender
// already holds a receipt. This journal keeps acceptance and arrival in step:
// written before the steer and drained against the recipient's own transcript,
// a fragment that landed is never sent twice and one that did not is sent again
// (agent-coordinator.ts owns the drain).
//
// One file per Project, keyed by stem: `<sessionDir>/.pi-bridge/mail`, the
// daemon's own directory there (the placement file lives in it too). It sits in
// the session directory, the namespace the storage lock already excludes, and it
// carries no `.jsonl` suffix so neither pi's discovery nor the daemon's scanner
// reads it as a Session.
//
// A line is one fragment; the file is rewritten on drain, so a crash mid-append
// can leave at most one torn line, which the reader drops.
// ============================================================================

import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentMessageDetails } from "../../core/index.ts";
import type { ProjectConfig } from "../storage/index.ts";

/** One journaled fragment: agent mail that a Session's transcript does not hold
 * yet. `trigger` is how the recipient takes it, and a replay must not change it:
 * a task starts the recipient's turn, a message only lands in it. */
export interface JournaledMail {
	readonly stem: string;
	readonly customType: string;
	readonly content: string;
	readonly details: AgentMessageDetails;
	readonly trigger: boolean;
}

/** The journal's path: the daemon's own directory in the Project's session
 * directory, beside the placement file. No `.jsonl` suffix, because every
 * scanner reads that as a Session. */
export function mailboxPath(project: ProjectConfig): string {
	return join(project.sessionDir, ".pi-bridge", "mail");
}

/** The mail one Session's transcript still owes it, oldest first. */
export function readMail(project: ProjectConfig, stem: string): JournaledMail[] {
	return readAll(project).filter((entry) => entry.stem === stem);
}

/** Durably append one fragment before it is steered. Synchronous on purpose: the
 * send follows in the same tick, so the crash window is the syscall's. */
export function appendMail(project: ProjectConfig, stem: string, mail: Omit<JournaledMail, "stem">): void {
	const entry: JournaledMail = { stem, ...mail };
	const path = mailboxPath(project);
	// The directory may not exist yet: a Project's session directory is created by
	// the first Session, and mail can be accepted before one has been opened here.
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

/** Replace one Session's journal lines with what it still owes. Other Sessions'
 * lines are untouched, and an empty journal removes the file. */
export function rewriteMail(project: ProjectConfig, stem: string, owed: readonly JournaledMail[]): void {
	const path = mailboxPath(project);
	const kept = [...readAll(project).filter((entry) => entry.stem !== stem), ...owed];
	if (kept.length === 0) {
		rmSync(path, { force: true });
		return;
	}
	writeFileSync(path, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

/** Every journaled fragment, whatever Session it is for. */
function readAll(project: ProjectConfig): JournaledMail[] {
	let text: string;
	try {
		text = readFileSync(mailboxPath(project), "utf8");
	} catch {
		return [];
	}
	const mail: JournaledMail[] = [];
	for (const line of text.split("\n")) {
		if (line === "") continue;
		const entry = parseLine(line);
		if (entry !== undefined) mail.push(entry);
	}
	return mail;
}

/** Parse one line. The file outlives the code that wrote it, so the shape is
 * checked rather than assumed. A torn append is not a Session's mail. */
function parseLine(line: string): JournaledMail | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const candidate = raw as Record<string, unknown>;
	const stem = candidate.stem;
	if (typeof stem !== "string" || stem === "") return undefined;
	if (typeof candidate.customType !== "string" || typeof candidate.content !== "string") return undefined;
	const details = candidate.details;
	if (typeof details !== "object" || details === null || Array.isArray(details)) return undefined;
	// A line written before the flag existed is a queue-only fragment, which is what
	// every delivery was then.
	const trigger = candidate.trigger === true;
	const provenance = details as Record<string, unknown>;
	const { bridge, kind, sender, recipient, submissionId, outcome } = provenance;
	if (bridge !== "agent_message") return undefined;
	if (kind !== "message" && kind !== "new_task" && kind !== "final_answer") return undefined;
	if (typeof sender !== "string" || typeof submissionId !== "string") return undefined;
	if (typeof recipient !== "string") return undefined;
	if (outcome !== undefined && outcome !== "completed" && outcome !== "errored") return undefined;
	return {
		stem,
		customType: candidate.customType,
		content: candidate.content,
		trigger,
		// Every field the mail path reads has been checked above: the cast states
		// that narrowing, not an assumption about the file.
		details: details as AgentMessageDetails,
	};
}
