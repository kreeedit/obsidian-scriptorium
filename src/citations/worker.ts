import registerPromiseWorker from 'promise-worker/register';
import { initSync } from '@retorquere/bibtex-parser';

// The WASM binary is embedded into the worker bundle as base64 by esbuild
// (loader: binary) and decoded to a Uint8Array at load time.
import wasmBytes from '@retorquere/bibtex-parser/bibtex_parser_bg.wasm';

import { DatabaseType, EntryData, loadEntries } from './types';

// Initialize the WASM BibTeX parser synchronously from the embedded bytes.
// This never fetches anything, so it works inside Obsidian's sandbox.
initSync({ module: wasmBytes });

registerPromiseWorker(
  (msg: { databaseRaw: string; databaseType: DatabaseType }): EntryData[] => {
    return loadEntries(msg.databaseRaw, msg.databaseType);
  },
);
