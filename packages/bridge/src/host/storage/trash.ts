// ============================================================================
// Trash moves — the reserved `.trash/` namespace and the legacy `.archive/`
// fold-in.
//
// Trashing is a filesystem move, not a delete: the Session file leaves
// discovery, and moving it back is a manual operation. Both endpoints are
// containment-checked, so a symlinked `.trash` cannot redirect a move outside
// the Project's session namespace.
// ============================================================================

import { existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { join } from "node:path";
import { isContained } from "../path-containment.ts";
import { containedSessionFile, isTrashedStem, realpathOrSelf, resolveStemPath, TRASH_DIR } from "./addressing.ts";
import type { ProjectConfig } from "./contract.ts";

/** The namespace this one replaced, when "archive" still meant "move the file
 * away". Read once, at Worker start, to fold old trashes in. */
const LEGACY_TRASH_DIR = ".archive";

/**
 * Fold a pre-rename `.archive/` namespace into `.trash/`: the files were moved
 * away when "archive" meant exactly what "trash" means now, so the word moved
 * and the storage followed. Both directories existing at once is reported and
 * left alone — merging two trees risks a clobber, and the old files stay
 * recoverable by hand.
 *
 * Renaming the directory, never its contents: a symlinked legacy directory
 * moves the link, not what it points at.
 */
export function migrateLegacyTrashDir(project: ProjectConfig, onWarning: (message: string) => void): void {
	const sessionDir = project.sessionDir;
	const legacy = join(sessionDir, LEGACY_TRASH_DIR);
	if (!existsSync(legacy)) return;
	const current = join(sessionDir, TRASH_DIR);
	if (existsSync(current)) {
		onWarning(
			`Both ${LEGACY_TRASH_DIR} and ${TRASH_DIR} exist in ${sessionDir}; ` +
				`leaving ${LEGACY_TRASH_DIR} untouched (merge it into ${TRASH_DIR} by hand).`,
		);
		return;
	}
	try {
		renameSync(legacy, current);
	} catch (error) {
		onWarning(
			`Could not rename ${legacy} to ${current} ` +
				`(${error instanceof Error ? error.message : String(error)}); those trashed sessions stay undiscovered.`,
		);
	}
}

/**
 * Trash a durable Session file: move `<sessionDir>/<stem>.jsonl` to the
 * reserved `<sessionDir>/.trash/` prefix, preserving the stem's relative
 * structure. Returns the destination path.
 *
 * The caller must end the Session's runtime first (`Daemon.trashSession`):
 * disposal finalizes the in-flight turn, which can create or advance the
 * file, so moving before disposal could leave a file at the old address.
 *
 * Both endpoints are containment-checked — the source through
 * `containedSessionFile`, the destination directory before and after
 * creation — so a symlinked `.trash` cannot redirect the move outside the
 * Project's namespace. Throws when the source is missing, the stem is
 * already trashed, or the destination exists (a rename would silently
 * clobber it).
 */
export function trashStemFile(project: ProjectConfig, stem: string): string {
	if (isTrashedStem(stem)) throw new Error(`Session is already trashed: ${stem}`);
	const sessionDir = project.sessionDir;
	const real = containedSessionFile(project, resolveStemPath(project, stem));
	if (real === null) throw new Error(`Session has no file to trash: ${stem}`);

	const dirReal = realpathOrSelf(sessionDir);
	const trashRoot = join(sessionDir, TRASH_DIR);
	if (existsSync(trashRoot) && !isContained(dirReal, realpathSync(trashRoot))) {
		throw new Error("Trash directory escapes the project directory");
	}

	const parts = stem.split("/");
	const destDir = join(trashRoot, ...parts.slice(0, -1));
	mkdirSync(destDir, { recursive: true });
	const destDirReal = realpathSync(destDir);
	if (!isContained(dirReal, destDirReal)) throw new Error("Trash directory escapes the project directory");

	const dest = join(destDirReal, `${parts[parts.length - 1]}.jsonl`);
	if (existsSync(dest)) throw new Error(`Trashed session already exists: ${stem}`);
	renameSync(real, dest);
	return dest;
}
