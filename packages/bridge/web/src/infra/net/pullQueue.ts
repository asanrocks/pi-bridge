// ============================================================================
// pullQueue — the feature-facing seam for lazy demand.
//
// Rendered actions declare the lazy fields they need here; the call is a
// forward to the browser Session component's `demandPulls`, which owns the
// outbox, the batch, in-flight bookkeeping, and the retry. This module holds
// no queue: a module-level outbox would outlive the component instance and
// make two instances share pull state.
//
// Kept under this name while call sites migrate; `sessionDemandPulls` in
// `sessionApp.ts` is the application's supported surface.
// ============================================================================

import type { PullRequestItem } from "../../../../src/model/index.ts";
import { sessionDemandPulls } from "./sessionApp.ts";

/** Declare lazy content a rendered view needs. Idempotent: the component
 * filters duplicates, already-fetched fields, and in-flight reads. */
export function enqueuePulls(items: PullRequestItem[]): void {
	sessionDemandPulls(items);
}
