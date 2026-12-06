/**
 * The esbuild config bundles `src/worker.ts` (with the WASM parser embedded)
 * into a standalone script and exposes its source text under this virtual
 * module name. At runtime the plugin spawns it as a Blob worker.
 */
declare module 'worker:citation-database' {
  const workerSource: string;
  export default workerSource;
}

declare module '@retorquere/bibtex-parser/bibtex_parser_bg.wasm' {
  const bytes: Uint8Array;
  export default bytes;
}
