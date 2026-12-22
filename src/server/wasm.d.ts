declare module '*.wasm' {
  const mod: WebAssembly.Module;
  export default mod;
}

interface CacheStorage {
  readonly default: Cache;
}
