// ============================================================================
// binding — may a completion still publish for this Project? (ADR 18)
//
// A read or command composed against one registration must not write over the
// data of the registration that replaced it. The directory is the authority, so
// the test is simply "does the directory still name the registration I
// composed against". No captured binding (a raw client that never received a
// directory) is not a mismatch.
// ============================================================================

import type { BridgeClient } from "../../../../src/core/index.ts";

export function registrationHeld(client: BridgeClient, projectId: string, authorization: string | null): boolean {
	if (authorization === null) return true;
	return client.authorizationOf(projectId) === authorization;
}
