// ============================================================================
// Worker routing — which accepted registration serves what.
//
// `contract.ts` names the surface a Daemon codes against; `registry.ts`
// implements the claim, the address table, and the two reads over the set.
// Callers enter here only.
// ============================================================================

export type { WorkerRouting } from "./contract.ts";
export { createWorkerRouting } from "./registry.ts";
