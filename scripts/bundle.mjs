// Builds the bundle: Usher, Pi, pi-mcp, the ACP SDK and their dependencies in bundle/, with
// esbuild. The unbundled output (dist/, from tsc) is built separately; see package.json.
//
// bundle/bin.js is the bundle's bin entry (src/bundle-bin.ts); bundle/pi/package.json is a copy of
// Pi's package.json, which that entry points Pi at so Pi reports its own name and version.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const outdir = path.join(root, "bundle");
const piPackageJson = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");

fs.rmSync(outdir, { recursive: true, force: true });
await esbuild.build({
  absWorkingDir: root,
  entryPoints: { bin: "src/bundle-bin.ts" },
  bundle: true,
  platform: "node",
  format: "esm",
  // Pi's package and its model runtime are loaded on first use (bin.ts, pi-internals.ts); with
  // splitting each dynamic import stays a separate file, so `usher status` loads only what it needs.
  splitting: true,
  outdir,
  // Some bundled packages are CommonJS and call require(); an ES module has none.
  banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" },
  logLevel: "warning",
});
fs.mkdirSync(path.join(outdir, "pi"));
fs.copyFileSync(piPackageJson, path.join(outdir, "pi", "package.json"));
