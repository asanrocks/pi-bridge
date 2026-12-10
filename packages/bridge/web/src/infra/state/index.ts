// The browser state component's DOM-free door: the store and the values,
// selectors, and capabilities the UI reads it through.
//
// This file must not reach a module that contains JSX. The bridge suite drives
// the vanilla store under Node, and the root tsconfig compiles those tests
// without a JSX setting, so a React binding here would make the store
// unimportable from the very tests that check it. The bindings live in
// `react.ts`; feature and app code imports both doors. The boundary gate
// enforces both facts: this door is declared DOM-free, and both doors may wrap
// only the declared modules.
export {
	type ComposerDraft,
	type SelectionPick,
	selectDraftImages,
} from "./composer.ts";
export { type ConnectionStatus, connectionStatus } from "./connectionStatus.ts";
export {
	type AgentRows,
	addressKeyOf,
	agentRowsKey,
	type ConnectionState,
	type SessionFolderPage,
	type SettlementNotice,
} from "./protocol.ts";
export {
	isInsecureOrigin,
	noteSecureContextFailure,
	type SecureContextStep,
	secureContextGuide,
} from "./secureContext.ts";
export { type ClientStore, getStore } from "./store.ts";
export {
	type BrowserMemory,
	type BrowserTarget,
	browserMemoryOf,
	consumeSendAnchor,
	lastUserEntryIdOnPath,
	projectCwdOf,
	resolveRenderLeafTarget,
	selectRenderDiverged,
	type Toast,
} from "./ui.ts";
