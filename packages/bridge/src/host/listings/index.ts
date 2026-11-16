// ============================================================================
// Session listings — the component's public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/host/listings/`. `catalog.ts` and `locations.ts` are
// implementation details; the boundary check enforces the rule.
// ============================================================================

export type { ListingsOptions } from "./component.ts";
export { createSessionListings } from "./component.ts";
export type {
	ListingChange,
	ListingLiveSession,
	ListingLiveSource,
	ListingPublication,
	ListingQueueRebuild,
	ListingRefreshInput,
	SessionListings,
} from "./contract.ts";
export type { AdmissionToken } from "./locations.ts";
