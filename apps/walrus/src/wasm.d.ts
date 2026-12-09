// A .wasm file imported in the Worker is a compiled module (wrangler bundles it as one).
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
