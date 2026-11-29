// Builds the bundle: Usher, Pi, pi-mcp, the ACP SDK and their dependencies in bundle/, with
// esbuild. The unbundled output (dist/, from tsc) is built separately; see package.json.
//
// bundle/bin.js is the bundle's bin entry (src/bundle-bin.ts); bundle/pi/package.json is a copy of
// Pi's package.json, which that entry points Pi at so Pi reports its own name and version.
//
// Picture resizing (Pi resizes every prompt and tool-result picture) needs two things on disk:
// - photon, which reads its wasm file from beside its own script (__dirname) when it loads. It is
//   not bundled: its script, wasm and package.json (no "type", so the script stays CommonJS) are
//   copied unchanged to bundle/photon/, and the bundle imports it from there. Bundled, it would
//   look for the wasm beside the chunk, and an ES module has no __dirname; Pi then drops the
//   picture without an error.
// - Pi's resize worker, which Pi starts from beside its resize module (bundle/, like every chunk):
//   bundle/image-resize-worker.js, an entry point of its own.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { packageDirsOf, thirdPartyNotices } from "./notices.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const outdir = path.join(root, "bundle");
const piDir = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
const photonDir = path.join(root, "node_modules", "@silvia-odwyer", "photon-node");
const PHOTON_FILES = ["package.json", "photon_rs.js", "photon_rs_bg.wasm", "LICENSE.md"];

/** Imports of photon go to the copy in bundle/photon/; every chunk sits in bundle/. */
const photonFromCopy = {
  name: "photon-from-copy",
  setup(build) {
    build.onResolve({ filter: /^@silvia-odwyer\/photon-node$/ }, () => ({ path: "./photon/photon_rs.js", external: true }));
  },
};

fs.rmSync(outdir, { recursive: true, force: true });
fs.rmSync(path.join(root, "THIRD-PARTY-NOTICES"), { force: true });
const { metafile } = await esbuild.build({
  absWorkingDir: root,
  entryPoints: {
    bin: "src/bundle-bin.ts",
    "image-resize-worker": path.join(piDir, "dist", "utils", "image-resize-worker.js"),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  // Pi's package and its model runtime are loaded on first use (bin.ts, pi-internals.ts); with
  // splitting each dynamic import stays a separate file, so `usher status` loads only what it needs.
  splitting: true,
  outdir,
  plugins: [photonFromCopy],
  // Some bundled packages are CommonJS and call require(); an ES module has none.
  banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" },
  logLevel: "warning",
  metafile: true,
});
fs.mkdirSync(path.join(outdir, "pi"));
fs.copyFileSync(path.join(piDir, "package.json"), path.join(outdir, "pi", "package.json"));
fs.mkdirSync(path.join(outdir, "photon"));
for (const file of PHOTON_FILES) fs.copyFileSync(path.join(photonDir, file), path.join(outdir, "photon", file));

// THIRD-PARTY-NOTICES (published, git-ignored): every package esbuild bundled, plus photon, which
// is copied, not bundled, so esbuild's list leaves it out. esbuild's list is kept beside the
// unbundled output, which is not published, for the test that checks the notices against it.
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "bundle-metafile.json"), JSON.stringify(metafile));
const notices = thirdPartyNotices([...packageDirsOf(Object.keys(metafile.inputs), root), photonDir]);
fs.writeFileSync(path.join(root, "THIRD-PARTY-NOTICES"), notices.text);
console.log(`THIRD-PARTY-NOTICES: ${notices.packages.length} packages`);
if (notices.fallbacks.length > 0) {
  console.log(`No licence file; the standard text of the licence in package.json is used for ${notices.fallbacks.length}:`);
  for (const fallback of notices.fallbacks) console.log(`  ${fallback}`);
}
