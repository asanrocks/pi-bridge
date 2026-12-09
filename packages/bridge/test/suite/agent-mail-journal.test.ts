// Agent mail journal — the durable copy of mail a running recipient took as a
// steer.
//
// The journal is the only file the collaboration plane writes beside a Session's
// transcript, so these pin the three rules the drain depends on: a line belongs
// to one stem, a rewrite keeps other Sessions' mail, and a torn append is not a
// Session's mail. `agent-control-integration.test.ts` covers the drain itself.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectConfig } from "../../src/host/storage/index.ts";
import { appendMail, mailboxPath, readMail, rewriteMail } from "../../src/host/worker/mail-journal.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

function project(): ProjectConfig {
	const root = mkdtempSync(join(tmpdir(), "pi-bridge-mail-"));
	roots.push(root);
	return { id: "proj", cwd: root, sessionDir: join(root, "sessions") };
}

function mail(id: string) {
	return {
		customType: "multi_agent.inter_agent_message",
		content: `Message Type: MESSAGE\nTask name: /root/worker\nSender: /root\nPayload:\n${id}`,
		details: {
			bridge: "agent_message" as const,
			kind: "message" as const,
			sender: "/root",
			recipient: "/root/worker",
			submissionId: id,
		},
		trigger: false,
	};
}

describe("the agent mail journal", () => {
	it("keeps one Session's mail out of another's, in acceptance order", () => {
		const projectConfig = project();
		appendMail(projectConfig, "root/worker", mail("first"));
		appendMail(projectConfig, "root/other", mail("elsewhere"));
		appendMail(projectConfig, "root/worker", mail("second"));

		expect(readMail(projectConfig, "root/worker").map((entry) => entry.details.submissionId)).toEqual([
			"first",
			"second",
		]);
		expect(readMail(projectConfig, "root/other")).toHaveLength(1);
	});

	it("rewrites one Session's lines and leaves the rest of the journal alone", () => {
		const projectConfig = project();
		appendMail(projectConfig, "root/worker", mail("first"));
		appendMail(projectConfig, "root/other", mail("elsewhere"));

		rewriteMail(projectConfig, "root/worker", []);
		expect(readMail(projectConfig, "root/worker")).toEqual([]);
		expect(readMail(projectConfig, "root/other").map((entry) => entry.details.submissionId)).toEqual(["elsewhere"]);
	});

	it("removes the file once nothing is owed, so a delivery pays no read", () => {
		const projectConfig = project();
		appendMail(projectConfig, "root/worker", mail("only"));
		expect(existsSync(mailboxPath(projectConfig))).toBe(true);

		rewriteMail(projectConfig, "root/worker", []);
		expect(existsSync(mailboxPath(projectConfig))).toBe(false);
		expect(readMail(projectConfig, "root/worker")).toEqual([]);
	});

	it("drops a torn append and a line whose shape is not mail", () => {
		const projectConfig = project();
		appendMail(projectConfig, "root/worker", mail("kept"));
		const path = mailboxPath(projectConfig);
		// A crash between the write and the flush can leave half a line, and the file
		// outlives the code that wrote it: neither is a reason to lose the mail beside it.
		writeFileSync(path, `${readFileSync(path, "utf8")}{"stem":"root/worker","content":`, "utf8");
		writeFileSync(
			path,
			`${readFileSync(path, "utf8")}{"stem":"root/worker","customType":"x","content":"y","details":{}}\n`,
			"utf8",
		);

		expect(readMail(projectConfig, "root/worker").map((entry) => entry.details.submissionId)).toEqual(["kept"]);
	});
});
