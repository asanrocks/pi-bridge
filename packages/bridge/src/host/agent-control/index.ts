// ============================================================================
// Agent control — the component's public entry point.
//
// Outside code imports this module (or `contract.ts` for types) and nothing
// else under `src/host/agent-control/`. It owns the collaboration tool surface
// (`spawn_agent`, `send_message`, `followup_task`, `wait_agent`,
// `interrupt_agent`, `list_agents`), the live agent tree with its capacity,
// wait, and residency policies, the canonical task-path grammar, the
// inter-agent envelope, and the role briefs. Creating, delivering to, and
// collecting runtimes stay with the Worker through `AgentControlDeps`; a
// Session runtime is given only the `AgentToolProvider` this module returns.
// ============================================================================

export { ROOT_PATH } from "./addressing.ts";
export type {
	AgentAddress,
	AgentControl,
	AgentControlDeps,
	AgentFragment,
	AgentResumeContext,
	AgentSpawnContext,
	AgentStatus,
	AgentTaskAdmission,
	AgentToolProvider,
	ControlledAgent,
	ForkTurns,
	RecordedSettlement,
	SpawnAgentRequest,
} from "./contract.ts";
export { createAgentControl, MAX_CONCURRENT_TURNS } from "./control.ts";
export { interAgentBody, mailEnvelope, settledStatus } from "./mail.ts";
export { POLICY_CUSTOM_TYPE, subAgentPolicy } from "./policy.ts";
