// ============================================================================
// The beautified shell command — the collapsed bash action renders the command
// with two decorations (rendered as spans by the web layer): command words
// ("npm run", "git commit") as tinted chips, and abbreviated tokens as
// dimmed italic text (the title carries the original). Purely cosmetic: the
// raw command stays the data model; the expanded card's header line shows it
// unmodified.
//
// Front-end: a quote-aware piece scanner — NOT a shell parser. It tracks
// '…'/"…"/backslash escapes and unquoted &&/;/|/||, the minimum context the
// decoration rules need to stay out of quoted strings ('rg "foo|bar"' must not
// chip foo/bar). Consciously untracked: $(…), backticks, heredocs — rare in
// agent one-liners, cosmetic failure mode. The piece stream is the seam where
// a real token source (e.g. Shiki's bash grammar) could slot in later.
//
// Rules (deliberately ad-hoc heuristics over pieces):
//   1. a leading "cd <dir> <sep>" is elided by its relation to the cwd (under
//      it → cwd-relative chip; equal to it → no-op "cd;" chip; outside it
//      → elided-prefix chip keeping the last two segments);
//   2. any path-shaped word (absolute or ./ ../-prefixed) with more than
//      two real segments is elided to its last two ("/a/b/c/d.ts" →
//      "...c/d.ts"; "../.." never leaks beside a "..." label);
//   3. the first command of every separated segment gets a chip — words
//      containing "=" (env assignments) don't count and keep the
//      expectation alive ("FOO=1 npm test" chips npm) — plus its
//      subcommand when the parent is a known multi-word tool (npm, git,
//      cargo, docker, …). Boring text/file utilities (ls, head, tail, rg,
//      sed, cat, …) end the expectation without a chip.
// ============================================================================

import { displayPath } from "./paths.ts";

/** One piece of a beautified shell command: literal text, a highlighted
 * command word, or an elided token (shortened label + the original for the
 * hover title). */
export type ShellCommandSegment =
	| { kind: "text"; text: string }
	| { kind: "cmd"; text: string }
	| { kind: "elide"; label: string; original: string };

/** Scanner output: an unquoted word, a whole quoted span (quotes included,
 * never decorated inside), an unquoted command separator, or whitespace. */
export interface ShellPiece {
	kind: "word" | "quoted" | "sep" | "other";
	text: string;
}

/**
 * Split a shell command into quote-aware pieces. Single-quoted spans have
 * no escapes (shell truth); double-quoted spans honor backslash escapes;
 * outside quotes a backslash joins the following character to the word
 * (escaped spaces stay in the word). "|" and ";" always separate unquoted;
 * "&" separates only doubled ("&&") — a lone "&" is a word character
 * ("2>&1"). Unterminated quotes run to the end of the string. Adjacent
 * same-kind runs merge, so concatenating all piece texts round-trips the
 * input exactly.
 */
export function scanShellPieces(text: string): ShellPiece[] {
	const pieces: ShellPiece[] = [];
	const push = (kind: ShellPiece["kind"], t: string) => {
		if (t.length === 0) return;
		const prev = pieces[pieces.length - 1];
		if (prev !== undefined && prev.kind === kind) prev.text += t;
		else pieces.push({ kind, text: t });
	};
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (/\s/.test(c)) {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j])) j++;
			push("other", text.slice(i, j));
			i = j;
			continue;
		}
		if (c === "'" || c === '"') {
			let j = i + 1;
			while (j < text.length) {
				if (c === '"' && text[j] === "\\") {
					j += 2;
					continue;
				}
				if (text[j] === c) break;
				j++;
			}
			const end = Math.min(j + 1, text.length); // include the closing quote when found
			push("quoted", text.slice(i, end));
			i = end;
			continue;
		}
		if (c === ";" || c === "|" || (c === "&" && text[i + 1] === "&")) {
			const doubled = (c === "|" || c === "&") && text[i + 1] === c;
			push("sep", text.slice(i, i + (doubled ? 2 : 1)));
			i += doubled ? 2 : 1;
			continue;
		}
		let j = i;
		while (j < text.length) {
			const d = text[j];
			if (/\s/.test(d) || d === "'" || d === '"' || d === ";" || d === "|") break;
			if (d === "&" && text[j + 1] === "&") break;
			if (d === "\\" && j + 1 < text.length) {
				j += 2;
				continue;
			}
			j++;
		}
		push("word", text.slice(i, j));
		i = j;
	}
	return pieces;
}

/** Elide a shell command into display segments. A command nothing applies
 * to yields a single text segment — callers can treat a one-text result as
 * "no decoration needed". */
export function beautifyShellCommand(command: string, cwd?: string | null): ShellCommandSegment[] {
	const pieces = scanShellPieces(command);
	const out: ShellCommandSegment[] = [];
	const pushText = (t: string) => {
		if (t.length === 0) return;
		const prev = out[out.length - 1];
		if (prev?.kind === "text") prev.text += t;
		else out.push({ kind: "text", text: t });
	};
	const textOf = (from: number, to: number) =>
		pieces
			.slice(from, to)
			.map((p) => p.text)
			.join("");
	// First non-whitespace piece at or after `from`; -1 when none.
	const nextNonOther = (from: number): number => {
		for (let k = from; k < pieces.length; k++) if (pieces[k].kind !== "other") return k;
		return -1;
	};

	let idx = 0;

	// Rule 1: leading "cd <dir> <sep>" — three shapes:
	//   dir under cwd   → one chip "cd <relative>" (the separator is elided);
	//   dir is the cwd  → one chip "cd;" — a no-op cd, nothing to show;
	//   dir outside cwd → "cd" and the separator stay plain text; a deep dir
	//                     elides its prefix to a "…" chip with the last two
	//                     segments as plain text (a shallow dir stays raw —
	//                     eliding "/" would be decoration without gain).
	// In every shape the dir is consumed here, so rule 2 never re-elides it.
	if (pieces[0]?.kind === "word" && pieces[0].text === "cd") {
		const dirIdx = nextNonOther(1);
		const sepIdx = dirIdx >= 0 ? nextNonOther(dirIdx + 1) : -1;
		if (dirIdx >= 0 && sepIdx >= 0 && pieces[dirIdx]?.kind === "word" && pieces[sepIdx]?.kind === "sep") {
			const dir = pieces[dirIdx].text;
			const relative = displayPath(dir, cwd ?? null);
			if (relative !== dir) {
				out.push({
					kind: "elide",
					label: relative.length > 0 ? `cd ${relative}` : "cd;",
					original: textOf(0, sepIdx + 1),
				});
				idx = sepIdx + 1;
			} else {
				// Real segments only — ".."/"." are not content; a dir without
				// two real trailing segments stays raw.
				const parts = dir.split("/").filter((p) => p !== "" && p !== "." && p !== "..");
				const tail = parts.length > 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : null;
				const elided = tail !== null ? dir.slice(0, dir.length - tail.length) : "";
				if (tail !== null && elided.length > 1) {
					pushText(textOf(0, dirIdx)); // "cd "
					out.push({ kind: "elide", label: "…", original: dir });
					pushText(tail);
					pushText(textOf(dirIdx + 1, sepIdx + 1)); // " &&"
					idx = sepIdx + 1;
				}
			}
		}
	}

	// Rules 2+3 over the remaining pieces. `expectCommand` is true at the
	// start and after every separator; an env-assignment word ("FOO=1")
	// keeps it alive, any other word ends it (boring commands included).
	let expectCommand = true;
	while (idx < pieces.length) {
		const p = pieces[idx];
		if (p === undefined) break;
		if (p.kind === "sep") {
			pushText(p.text);
			expectCommand = true;
			idx++;
			continue;
		}
		if (p.kind !== "word") {
			pushText(p.text);
			idx++;
			continue;
		}
		const word = p.text;

		// Rule 2: path-shaped words elide to their last two real segments.
		const elided = elidePathWord(word);
		if (elided !== null) {
			out.push(elided);
			expectCommand = false;
			idx++;
			continue;
		}

		if (expectCommand) {
			if (word.includes("=")) {
				// env assignment — the real command is still coming
				pushText(word);
				idx++;
				continue;
			}
			expectCommand = false;
			if (WORD.test(word) && !BORING_COMMANDS.has(word)) {
				// Rule 3: chip the command word; a known parent also chips its
				// subcommand ("npm run", "git commit") when the next word is one.
				const wsIdx = idx + 1;
				const subIdx = idx + 2;
				if (
					SUBCOMMAND_PARENTS.has(word) &&
					pieces[wsIdx]?.kind === "other" &&
					pieces[subIdx]?.kind === "word" &&
					SUB_WORD.test(pieces[subIdx].text)
				) {
					out.push({ kind: "cmd", text: `${word}${pieces[wsIdx].text}${pieces[subIdx].text}` });
					idx = subIdx + 1;
				} else {
					out.push({ kind: "cmd", text: word });
					idx++;
				}
				continue;
			}
		}
		pushText(word);
		idx++;
	}
	return out;
}

/** Rule 2 helper — elide a path-shaped word ("/a/b/c/d.ts", "./x/y.ts",
 * "../../x/y.ts") with more than two real segments to its last two. */
function elidePathWord(word: string): ShellCommandSegment | null {
	if (!word.startsWith("/") && !word.startsWith("./") && !word.startsWith("../")) return null;
	const parts = word.split("/").filter((p) => p !== "" && p !== "." && p !== "..");
	if (parts.length <= 2) return null;
	return {
		kind: "elide",
		label: `...${parts[parts.length - 2]}/${parts[parts.length - 1]}`,
		original: word,
	};
}

/** Text/file utilities that never get a command chip — they are the noise a
 * summary wants to de-emphasize, not the signal. */
const BORING_COMMANDS = new Set([
	"ls",
	"head",
	"tail",
	"rg",
	"sed",
	"cat",
	"echo",
	"cd",
	"pwd",
	"grep",
	"find",
	"fd",
	"wc",
	"sort",
	"uniq",
	"tr",
	"cut",
	"touch",
	"mkdir",
	"rmdir",
	"rm",
	"cp",
	"mv",
	"ln",
	"chmod",
	"chown",
	"du",
	"df",
	"ps",
	"kill",
	"which",
	"whereis",
	"file",
	"stat",
	"date",
	"whoami",
	"id",
	"env",
	"printenv",
	"export",
	"set",
	"unset",
	"source",
	"alias",
	"sleep",
	"true",
	"false",
	"test",
	"xargs",
	"tee",
	"less",
	"more",
	"diff",
	"cmp",
	"md5sum",
	"sha256sum",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"seq",
	"nl",
	"tac",
	"awk",
	"vim",
	"nvim",
	"nano",
]);

/** Tools whose first argument is a subcommand worth sharing the chip
 * ("npm run", "git commit", "docker compose"). */
const SUBCOMMAND_PARENTS = new Set([
	"git",
	"npm",
	"pnpm",
	"yarn",
	"bun",
	"deno",
	"cargo",
	"docker",
	"kubectl",
	"helm",
	"terraform",
	"pip",
	"pip3",
	"uv",
	"go",
	"brew",
	"apt",
	"apt-get",
	"dnf",
	"yum",
	"systemctl",
	"aws",
	"gcloud",
	"az",
	"dotnet",
	"composer",
	"poetry",
	"gem",
	"pi",
]);

const WORD = /^[A-Za-z][\w.-]*$/;
const SUB_WORD = /^[A-Za-z][\w-]*$/;
