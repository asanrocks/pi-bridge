// ============================================================================
// homeModelChoice — the Project home's pre-session model/thinking choice.
//
// The slot is scoped by endpoint and Project: equal Project names on two
// daemons are different execution environments, and a choice made for one must
// not be submitted to the other.
// ============================================================================

const MODEL_KEY_PREFIX = "pi-bridge:home-model:";

/** The persisted pre-session choice for one Project. */
export interface HomeModelChoice {
	provider: string;
	modelId: string;
	thinkingLevel?: string;
}

/** The localStorage key for one endpoint's Project home. */
export function homeModelKey(endpointId: string, projectId: string): string {
	return `${MODEL_KEY_PREFIX}${endpointId}:${projectId}`;
}

export function loadHomeModelChoice(endpointId: string, projectId: string): HomeModelChoice | null {
	try {
		const raw = localStorage.getItem(homeModelKey(endpointId, projectId));
		if (!raw) return null;
		const parsed = JSON.parse(raw) as HomeModelChoice;
		if (typeof parsed.provider !== "string" || typeof parsed.modelId !== "string") return null;
		return parsed;
	} catch {
		return null; // private mode / corrupt slot — degrade to the default
	}
}

export function saveHomeModelChoice(endpointId: string, projectId: string, choice: HomeModelChoice | null): void {
	try {
		const key = homeModelKey(endpointId, projectId);
		if (choice) localStorage.setItem(key, JSON.stringify(choice));
		else localStorage.removeItem(key);
	} catch {
		// Quota / private mode — the in-memory slot stands for this visit.
	}
}
