import esbuild from "esbuild";
await esbuild.build({
  entryPoints: ["test/styleMarks.test.ts"], bundle: true, platform: "node", format: "esm",
  outfile: "test/.out.mjs", logLevel: "error",
  plugins: [{ name: "stub", setup(b) {
    b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
    // minden obsidian-export egy üres osztály (CJS-proxy: a névvel importált exportok is feloldódnak)
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: "module.exports = new Proxy({}, { get: (_, k) => k === '__esModule' ? false : class { hide() {} } });",
      loader: "js",
    }));
  } }],
});
await import("./.out.mjs");
