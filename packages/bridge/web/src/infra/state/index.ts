// The browser state component's DOM-free door: the store, the values and
// selectors its slices expose, and the capability modules that present them.
//
// This file must not reach a module that contains JSX. The bridge suite drives
// the vanilla store under Node, and the root tsconfig compiles those tests
// without a JSX setting, so a React binding here would make the store
// unimportable from the very tests that check it. The bindings live in
// `react.ts`; feature and app code imports both doors.
export * from "./composer.ts";
export * from "./connectionStatus.ts";
export * from "./protocol.ts";
export * from "./secureContext.ts";
export { type ClientStore, createClientStore, getStore } from "./store.ts";
export * from "./ui.ts";
