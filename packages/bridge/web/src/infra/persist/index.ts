// The browser persistence component's public door: the address index that maps
// an address to its durable session id and the entry cache. The adapters are the
// component's outside world; nothing here reaches the socket, the store, or
// React.
export * from "./addressIndex.ts";
export * from "./entryCache.ts";
