// ============================================================================
// Snapshot reads — one path's content, or one directory's immediate children,
// at one repository state.
//
// The worktree half reads the filesystem fresh. The tree half translates the
// absolute path to a repository-relative one and reads git's object store or
// index from the repository root, because `git cat-file` and `ls-files` resolve
// relative to the process cwd. A missing path is a value (`absent`); a state
// that does not resolve is an error, so an unreachable recorded commit is
// never reported as a deleted file.
// ============================================================================

import { Buffer } from "node:buffer";
import type { Dirent } from "node:fs";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { DirectoryEntry, DirectoryListing, ReadFileEncoding, SnapshotFile } from "../../core/index.ts";
import { MAX_DIRECTORY_ENTRIES, MAX_READ_FILE_BYTES, MAX_READ_IMAGE_BYTES } from "./caps.ts";
import { execGitBufferCapped, execGitCapped } from "./git.ts";
import { absolutePathOf } from "./paths.ts";
import { type CommitState, parseRepositoryState } from "./state.ts";

/** True when the bytes look binary: a NUL in the first 8 KB, git's own
 * heuristic. */
function looksBinary(buf: Buffer): boolean {
	return buf.subarray(0, 8192).includes(0);
}

/** True when a state resolves to a tree; distinguishes "path not in this
 * tree" from "this state does not exist" after a failed object read. Peels to
 * `^{tree}`, not `^{commit}`: a commit peels to its tree, and the empty-tree
 * oid a root-commit review uses as its baseline is already one (ADR 14), so
 * both are states a path lookup can legitimately miss in. */
async function treeResolves(rev: string, cwd: string): Promise<boolean> {
	try {
		await execGitCapped(["rev-parse", "--verify", "--quiet", `${rev}^{tree}`], cwd);
		return true;
	} catch {
		return false;
	}
}

/** Byte cap on one staged-path listing. A directory with more staged content
 * than this is refused rather than silently reported as complete, because a
 * truncated flat path list cannot be converted into a trustworthy child set. */
const MAX_DIRECTORY_LIST_BYTES = 8 * 1024 * 1024;

/** True when the index is listable. Paired with `treeResolves` so a failed
 * `cat-file` can be told apart: an index that reads fine but lacks the path
 * (or holds it unmerged, with no stage-0 blob) is `absent`, while an index
 * that cannot be read at all stays an error. */
async function indexResolves(root: string, rel: string): Promise<boolean> {
	try {
		await execGitCapped(["ls-files", "-z", "--cached", "--", rel === "" ? "." : rel], root, MAX_DIRECTORY_LIST_BYTES);
		return true;
	} catch {
		return false;
	}
}

/** Media types a markdown image reference may resolve to. Other extensions
 * stay ordinary snapshot reads (binary or text) without a base64 payload. */
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".avif": "image/avif",
};

function imageMimeTypeOf(path: string): string | null {
	const dot = path.lastIndexOf(".");
	return dot < 0 ? null : (IMAGE_MIME_BY_EXTENSION[path.slice(dot).toLowerCase()] ?? null);
}

/** Read up to `len` bytes from a regular file; a short read is kept as what
 * actually arrived rather than padded with zeros. */
function readFilePrefix(abs: string, len: number): Buffer {
	const buf = Buffer.alloc(len);
	const fd = openSync(abs, "r");
	try {
		let offset = 0;
		while (offset < len) {
			const read = readSync(fd, buf, offset, len - offset, offset);
			if (read <= 0) break;
			offset += read;
		}
		return buf.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

/** The worktree half of the snapshot read: a direct, capped filesystem read.
 * Missing, non-file, or unreadable paths are `absent`. */
function readWorktreeAt(abs: string, encoding?: ReadFileEncoding): SnapshotFile {
	try {
		const st = statSync(abs);
		if (!st.isFile()) return { kind: "absent", state: "worktree", path: abs };
		const mimeType = encoding === "base64" ? imageMimeTypeOf(abs) : null;
		if (mimeType !== null) {
			if (st.size > MAX_READ_IMAGE_BYTES) {
				return { kind: "binary", state: "worktree", path: abs, bytes: st.size };
			}
			const buf = readFilePrefix(abs, st.size);
			return {
				kind: "binary",
				state: "worktree",
				path: abs,
				bytes: buf.length,
				content: buf.toString("base64"),
				mimeType,
			};
		}
		const len = Math.min(st.size, MAX_READ_FILE_BYTES);
		const buf = readFilePrefix(abs, len);
		if (looksBinary(buf)) return { kind: "binary", state: "worktree", path: abs, bytes: st.size };
		return {
			kind: "file",
			state: "worktree",
			path: abs,
			content: buf.toString("utf8"),
			truncated: st.size > MAX_READ_FILE_BYTES,
			bytes: st.size,
		};
	} catch {
		return { kind: "absent", state: "worktree", path: abs };
	}
}

/** Lines one untracked worktree file adds — its whole content, since it has no
 * old side, and the only way a new file can carry a `+N`: git's own diff never
 * counts a path it does not track. `additions` is null when the number would be
 * a prefix rather than the file's total (a file past the read cap, or past the
 * caller's remaining budget), and the caller reports no count instead of a
 * wrong one. `bytes` is what the read spent, never more than the read cap, so
 * one directive can hold a single budget across every untracked file. */
export function countWorktreeAdditions(
	abs: string,
	budget: number,
): { additions: number | null; binary: boolean; bytes: number } {
	if (budget <= 0) return { additions: null, binary: false, bytes: 0 };
	const file = readWorktreeAt(abs);
	if (file.kind === "absent") return { additions: null, binary: false, bytes: 0 };
	const bytes = Math.min(file.bytes, MAX_READ_FILE_BYTES);
	if (file.kind === "binary") return { additions: 0, binary: true, bytes };
	if (file.truncated || bytes > budget) return { additions: null, binary: false, bytes };
	return { additions: countLines(file.content), binary: false, bytes };
}

/** Newline count with git's line rule: a trailing partial line is a line. */
function countLines(content: string): number {
	let lines = 0;
	for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) === 10) lines++;
	return content !== "" && !content.endsWith("\n") ? lines + 1 : lines;
}

/** Nearest existing directory at or above an absolute path, so git can be
 * asked about a file (or a path whose file is gone) from a directory that is
 * still there. */
function nearestExistingAncestor(abs: string): string | null {
	let current = abs;
	for (;;) {
		try {
			if (statSync(current).isDirectory()) return current;
		} catch {
			// Missing or unreadable: keep walking up.
		}
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/** Repository root containing `absPath`, or null when it is outside a
 * repository. */
async function repoRootFor(absPath: string): Promise<string | null> {
	const start = nearestExistingAncestor(absPath);
	if (start === null) return null;
	try {
		const { output } = await execGitCapped(["rev-parse", "--show-toplevel"], start);
		const root = output.trim();
		return root === "" ? null : root;
	} catch {
		return null;
	}
}

/** `absPath` relative to `root` with forward slashes; null when outside.
 * The empty string is the repository root itself. */
function repoRelativePath(root: string, absPath: string): string | null {
	const rel = relative(root, absPath).split(sep).join("/");
	if (rel === ".." || rel.startsWith("../")) return null;
	return rel === "." ? "" : rel;
}

/** One git blob's full byte size, used only when a cap-clipped image read
 * needs to report the real size rather than the prefix it collected. */
async function gitBlobBytes(rev: string, root: string): Promise<number | null> {
	try {
		const { output } = await execGitCapped(["cat-file", "-s", rev], root);
		const size = Number(output.trim());
		return Number.isFinite(size) ? size : null;
	} catch {
		return null;
	}
}

/** Read one path at one repository state (ADR 14). Worktree reads hit the
 * filesystem; head/index/commit reads translate the path to a
 * repository-relative one and read git's tree or index. A path outside a
 * repository has no snapshot view: it is `absent`, not an error. Throws on an
 * invalid state, a relative path, or a spawn/timeout failure. When
 * `encoding: "base64"` is requested and the path carries an image extension,
 * the binary reply carries the image's base64 bytes and media type up to the
 * image cap; an oversized image keeps the binary value without the payload. */
export async function readFileAtSnapshot(
	path: string,
	state: string,
	encoding?: ReadFileEncoding,
): Promise<SnapshotFile> {
	const absPath = absolutePathOf(path);
	const parsed = parseRepositoryState(state);
	if (parsed.kind === "worktree") return readWorktreeAt(absPath, encoding);
	const root = await repoRootFor(absPath);
	const rel = root === null ? null : repoRelativePath(root, absPath);
	if (root === null || rel === null) return { kind: "absent", state: parsed.label, path: absPath };
	// `<rev>:<path>` resolves from the repository root; `:<path>` reads the index.
	const rev = parsed.kind === "index" ? `:${rel}` : `${parsed.rev}:${rel}`;
	const mimeType = encoding === "base64" ? imageMimeTypeOf(absPath) : null;
	if (mimeType !== null) {
		let output: Buffer;
		let truncated: boolean;
		try {
			({ output, truncated } = await execGitBufferCapped(["cat-file", "blob", rev], root, MAX_READ_IMAGE_BYTES));
		} catch (err) {
			const stateResolves =
				parsed.kind === "index" ? await indexResolves(root, rel) : await treeResolves(parsed.rev, root);
			if (stateResolves) return { kind: "absent", state: parsed.label, path: absPath };
			throw err;
		}
		if (truncated) {
			const bytes = (await gitBlobBytes(rev, root)) ?? output.length;
			return { kind: "binary", state: parsed.label, path: absPath, bytes };
		}
		return {
			kind: "binary",
			state: parsed.label,
			path: absPath,
			bytes: output.length,
			content: output.toString("base64"),
			mimeType,
		};
	}
	let output: string;
	let truncated: boolean;
	try {
		// `cat-file blob` (rather than `show`) rejects a tree with a nonzero
		// exit, so asking to read a directory is `absent`, matching the
		// worktree side instead of returning git's tree listing as content.
		({ output, truncated } = await execGitCapped(["cat-file", "blob", rev], root, MAX_READ_FILE_BYTES));
	} catch (err) {
		// A nonzero exit means the path is absent from that tree — unless the
		// state itself does not resolve, which is a real failure (an unreachable
		// recorded commit, an unreadable index).
		const stateResolves =
			parsed.kind === "index" ? await indexResolves(root, rel) : await treeResolves(parsed.rev, root);
		if (stateResolves) return { kind: "absent", state: parsed.label, path: absPath };
		throw err;
	}
	if (output.includes("\u0000")) {
		return { kind: "binary", state: parsed.label, path: absPath, bytes: Buffer.byteLength(output, "utf8") };
	}
	return {
		kind: "file",
		state: parsed.label,
		path: absPath,
		content: output,
		truncated,
		bytes: Buffer.byteLength(output, "utf8"),
	};
}

/** List one absolute directory's immediate children at one repository state
 * (ADR 14). Live listings read the filesystem; head/index/commit listings read
 * git's tree or index. A missing directory — or a snapshot state for a path
 * outside a repository — is `absent`, not an error. `.git` is never listed:
 * it is machine state, not project content. Throws on an invalid state, a
 * relative path, a spawn/timeout failure, or a staged listing over the byte
 * cap. */
export async function listDirectory(path: string, state: string): Promise<DirectoryListing> {
	const absPath = absolutePathOf(path);
	const parsed = parseRepositoryState(state);
	if (parsed.kind === "worktree") return listWorktreeDirectory(absPath);
	const root = await repoRootFor(absPath);
	const rel = root === null ? null : repoRelativePath(root, absPath);
	if (root === null || rel === null) {
		return { path: absPath, state: parsed.label, entries: [], omitted: 0, absent: true };
	}
	if (parsed.kind === "index") return listIndexDirectory(root, absPath, rel);
	return listTreeDirectory(root, absPath, rel, parsed);
}

/** Sort (directories first, then name), cap, and report the remainder. */
function finishListing(path: string, state: string, entries: DirectoryEntry[]): DirectoryListing {
	entries.sort((a, b) => {
		if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
		return a.name.localeCompare(b.name);
	});
	const omitted = Math.max(0, entries.length - MAX_DIRECTORY_ENTRIES);
	return { path, state, entries: entries.slice(0, MAX_DIRECTORY_ENTRIES), omitted, absent: false };
}

/** The live half of `listDirectory`. A symlink to a directory is a directory. */
function listWorktreeDirectory(abs: string): DirectoryListing {
	let dirents: Dirent[];
	try {
		dirents = readdirSync(abs, { withFileTypes: true });
	} catch {
		return { path: abs, state: "worktree", entries: [], omitted: 0, absent: true };
	}
	const entries: DirectoryEntry[] = [];
	for (const dirent of dirents) {
		if (dirent.name === ".git") continue;
		let isDirectory = dirent.isDirectory();
		if (!isDirectory && dirent.isSymbolicLink()) {
			try {
				isDirectory = statSync(join(abs, dirent.name)).isDirectory();
			} catch {
				// Broken symlink: keep it as a file.
			}
		}
		entries.push({ name: dirent.name, path: join(abs, dirent.name), isDirectory });
	}
	return finishListing(abs, "worktree", entries);
}

/** A commit/head listing: `git ls-tree` is already non-recursive, so it
 * returns exactly the immediate children. */
async function listTreeDirectory(
	root: string,
	abs: string,
	rel: string,
	state: CommitState,
): Promise<DirectoryListing> {
	const revPath = rel === "" ? `${state.rev}:` : `${state.rev}:${rel}`;
	let output: string;
	try {
		({ output } = await execGitCapped(["ls-tree", "-z", revPath], root, Number.MAX_SAFE_INTEGER));
	} catch (err) {
		// A directory missing from this tree is `absent`; an unresolvable
		// state is an error (a missing git object is not an empty directory).
		if (await treeResolves(state.rev, root)) {
			return { path: abs, state: state.label, entries: [], omitted: 0, absent: true };
		}
		throw err;
	}
	const entries: DirectoryEntry[] = [];
	for (const token of output.split("\0")) {
		if (token === "") continue;
		const tab = token.indexOf("\t");
		if (tab === -1) continue;
		const type = token.slice(0, tab).split(" ")[1];
		const name = token.slice(tab + 1);
		// A tree is a directory; a submodule gitlink ("commit") is one too.
		entries.push({ name, path: join(abs, name), isDirectory: type === "tree" || type === "commit" });
	}
	return finishListing(abs, state.label, entries);
}

/** An index listing. The index holds no tree objects, so immediate children
 * are derived from the flat staged path list: its sorted order groups a
 * directory's children together, so the first path component after the
 * requested directory names them. */
async function listIndexDirectory(root: string, abs: string, rel: string): Promise<DirectoryListing> {
	const { output, truncated } = await execGitCapped(
		["ls-files", "-z", "--cached", "--stage", "--", rel === "" ? "." : rel],
		root,
		MAX_DIRECTORY_LIST_BYTES,
	);
	if (truncated) throw new Error("Directory listing is too large");
	const prefix = rel === "" ? "" : `${rel}/`;
	const children = new Map<string, boolean>();
	for (const token of output.split("\0")) {
		if (token === "") continue;
		const tab = token.indexOf("\t");
		if (tab === -1) continue;
		const path = token.slice(tab + 1);
		if (!path.startsWith(prefix)) continue;
		const rest = path.slice(prefix.length);
		if (rest === "") continue;
		const slash = rest.indexOf("/");
		const name = slash === -1 ? rest : rest.slice(0, slash);
		children.set(name, slash !== -1 || children.get(name) === true);
	}
	if (children.size === 0) return { path: abs, state: "index", entries: [], omitted: 0, absent: true };
	const entries: DirectoryEntry[] = [...children].map(([name, isDirectory]) => ({
		name,
		path: join(abs, name),
		isDirectory,
	}));
	return finishListing(abs, "index", entries);
}
