// ============================================================================
// Session storage — the component's public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/host/storage/`. It owns Project configuration and the
// Session filesystem: `--allow` parsing and id validation, the stem grammar
// and containment rule, exclusive address reservation, the trash move and its
// subtree, and the per-directory exclusion lock. The boundary check enforces
// the door.
// ============================================================================

export {
	containedSessionFile,
	isTrashedStem,
	normalizeStem,
	reserveSessionFile,
	resolveStemPath,
	stemFromSessionPath,
	subtreeStemsUnder,
	TRASH_DIR,
} from "./addressing.ts";
export type { AcquireStorageLockOptions, ProjectConfig, StorageLock } from "./contract.ts";
export {
	buildProjects,
	canonicalizeCwd,
	deriveProjectId,
	parseAllowEntry,
	validateProjectId,
} from "./project.ts";
export { acquireStorageLock, storageLockPath, storageReclaimPath } from "./storage-lock.ts";
export { migrateLegacyTrashDir, trashStemFile } from "./trash.ts";
