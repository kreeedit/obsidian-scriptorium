import esbuild from "esbuild";
await esbuild.build({
  entryPoints: ["test/styleMarks.test.ts"], bundle: true, platform: "node", format: "esm",
  outfile: "test/.out.mjs", logLevel: "error",
  plugins: [{ name: "stub", setup(b) {
    b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class Menu {}; export class Notice { hide() {} }" }));
  } }],
});
await import("./.out.mjs");
