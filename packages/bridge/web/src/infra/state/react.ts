// The browser state component's React door: the store context the app
// provides and the hooks a component subscribes through.
//
// It is a second public entry rather than part of `index.ts` because JSX must
// stay out of the DOM-free door: the bridge suite imports the store under Node,
// where the compiler has no JSX setting. Keeping the split makes the rule
// structural instead of a comment.
export { StoreProvider, useStore } from "./store.tsx";
export { useViewModel } from "./useViewModel.ts";
