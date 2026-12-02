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
//
// The terminal interface (`usher code`, src/terminal*.ts) is Pi's interactive mode, which reads
// files by path too. They are copied unchanged from node_modules, and the build fails when one is
// missing or when Pi's directories hold a file the lists below do not name (a Pi upgrade that adds
// or moves one):
// - pi-tui's native Windows helper (x64 and arm64), which pi-tui looks for beside its own module
//   (native-module-path.js: <module dir>/native/win32/prebuilds/win32-<arch>/win32-platform.node);
//   every chunk sits in bundle/, so it goes to bundle/native/. Without it the interface still runs,
//   without the helper's keyboard and clipboard support.
// - The dark and light themes and the /export and /share page (template, stylesheet, script and its
//   vendored scripts), which Pi reads from its package directory: under bundle/pi/, where Pi's own
//   getThemesDir() and getExportTemplateDir() find them with PI_PACKAGE_DIR set as the bin entry sets it.
// Pi's README, docs, examples and CHANGELOG are not shipped; without the CHANGELOG, /changelog says
// it found no entries.
//
// The interface's code is loaded by `usher code` only. Every Usher module but the terminal ones
// imports Pi through a copy of Pi's index without the exports of its modes/ (the interactive mode
// and its components) and main.js; so the no-argument path's chunks hold neither Usher's terminal
// modules nor Pi's interactive mode. Pi's core still imports pi-tui, Pi's theme and a few of its
// components (to draw tool calls), so those stay in chunks the no-argument path loads.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { packageDirsOf, thirdPartyNotices, vendorScripts } from "./notices.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const outdir = path.join(root, "bundle");
const piDir = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
const piTuiDir = path.join(root, "node_modules", "@earendil-works", "pi-tui");
const photonDir = path.join(root, "node_modules", "@silvia-odwyer", "photon-node");
const PHOTON_FILES = ["package.json", "photon_rs.js", "photon_rs_bg.wasm", "LICENSE.md"];
const PI_TUI_NATIVE = ["x64", "arm64"].map((arch) => `native/win32/prebuilds/win32-${arch}/win32-platform.node`);
const PI_THEME_FILES = ["dark.json", "light.json"];
const PI_EXPORT_FILES = ["template.html", "template.css", "template.js", "vendor/marked.min.js", "vendor/marked-cjk-friendly.min.js", "vendor/highlight.min.js"];
/** The Usher modules that may import Pi's interactive mode. */
const TERMINAL_MODULE = /[\\/]src[\\/]terminal[^\\/]*\.ts$/;
/** Pi's index exports from these modules hold the interactive mode or load it. */
const INTERFACE_EXPORT = /^\.\/(modes\/|main\.js$)/;

/** Imports of photon go to the copy in bundle/photon/; every chunk sits in bundle/. */
const photonFromCopy = {
  name: "photon-from-copy",
  setup(build) {
    build.onResolve({ filter: /^@silvia-odwyer\/photon-node$/ }, () => ({ path: "./photon/photon_rs.js", external: true }));
  },
};

/**
 * Pi's index as the modules outside the terminal interface see it: its export statements, less
 * those from INTERFACE_EXPORT. Fails when the index holds anything but export-from statements and
 * comments, or no longer exports the interactive mode from modes/, as either would make the cut wrong.
 */
function piIndexWithoutInterface() {
  const index = fs.readFileSync(path.join(piDir, "dist", "index.js"), "utf8");
  const statement = /export\s*(?:type\s*)?\{[^}]*\}\s*from\s*"([^"]+)";/g;
  const rest = index.replace(statement, "").replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  if (rest.trim() !== "") throw new Error(`Pi's dist/index.js holds more than export-from statements: ${rest.trim().slice(0, 200)}`);
  const kept = [];
  let cut = false;
  for (const [text, from] of index.matchAll(statement)) {
    if (!INTERFACE_EXPORT.test(from)) kept.push(text);
    else if (/\bInteractiveMode\b/.test(text)) cut = true;
  }
  if (!cut) throw new Error("Pi's dist/index.js no longer exports InteractiveMode from modes/: check the cut in scripts/bundle.mjs");
  return kept.join("\n");
}

/** Pi's package, imported from outside src/terminal*.ts, is Pi's index without the interface. */
const piWithoutInterface = {
  name: "pi-without-interface",
  setup(build) {
    build.onResolve({ filter: /^@earendil-works\/pi-coding-agent$/ }, (args) =>
      TERMINAL_MODULE.test(args.importer) ? undefined : { path: "pi-index-without-interface", namespace: "usher-pi" },
    );
    build.onLoad({ filter: /.*/, namespace: "usher-pi" }, () => ({ contents: piIndexWithoutInterface(), resolveDir: path.join(piDir, "dist"), loader: "js" }));
  },
};

/**
 * Copies `files` (relative paths) from `fromDir` to `toDir`, failing when one is missing, and when
 * `fromDir` holds a file that is neither in `files` nor `bundled` (a code file esbuild bundled) nor
 * a type or map file: Pi may read it by path too.
 */
function shipFiles(fromDir, toDir, files, bundled = new Set()) {
  const listed = (dir, rel = "") =>
    fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
      const file = rel ? `${rel}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listed(dir, file) : [file];
    });
  if (bundled.size > 0) {
    // esbuild names the real path of what it bundled, so when node_modules is a link (a worktree
    // sharing another checkout's packages) the same file is looked up by its real path too.
    const wasBundled = (file) => bundled.has(file) || bundled.has(fs.realpathSync(file));
    const unknown = listed(fromDir).filter((file) => !files.includes(file) && !wasBundled(path.join(fromDir, file)) && !/\.d\.ts$|\.map$/.test(file));
    if (unknown.length > 0) throw new Error(`${fromDir} holds files the bundle neither bundles nor ships: ${unknown.join(", ")}; add them to the lists in scripts/bundle.mjs`);
  }
  for (const file of files) {
    const from = path.join(fromDir, file);
    if (!fs.existsSync(from)) throw new Error(`${from} is missing: the bundle ships it for the terminal interface; check the lists in scripts/bundle.mjs against Pi's package`);
    fs.mkdirSync(path.dirname(path.join(toDir, file)), { recursive: true });
    fs.copyFileSync(from, path.join(toDir, file));
  }
}

/** `fn`'s result with PI_PACKAGE_DIR set to `dir` (Pi's path functions read it on each call). */
function withPiPackageDir(dir, fn) {
  const previous = process.env.PI_PACKAGE_DIR;
  process.env.PI_PACKAGE_DIR = dir;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
    else process.env.PI_PACKAGE_DIR = previous;
  }
}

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
  plugins: [photonFromCopy, piWithoutInterface],
  // Some bundled packages are CommonJS and call require(); an ES module has none.
  banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" },
  logLevel: "warning",
  metafile: true,
});
fs.mkdirSync(path.join(outdir, "pi"));
fs.copyFileSync(path.join(piDir, "package.json"), path.join(outdir, "pi", "package.json"));
fs.mkdirSync(path.join(outdir, "photon"));
for (const file of PHOTON_FILES) fs.copyFileSync(path.join(photonDir, file), path.join(outdir, "photon", file));

// The files the terminal interface reads by path. Pi's own path functions say where Pi reads them
// from in its package and where it will look for them in the copy of its package directory.
const bundled = new Set(Object.keys(metafile.inputs).map((input) => path.join(root, input)));
const piConfig = await import(pathToFileURL(path.join(piDir, "dist", "config.js")).href);
for (const [dirOf, files] of [
  [piConfig.getThemesDir, PI_THEME_FILES],
  [piConfig.getExportTemplateDir, PI_EXPORT_FILES],
]) {
  shipFiles(withPiPackageDir(piDir, dirOf), withPiPackageDir(path.join(outdir, "pi"), dirOf), files, bundled);
}
shipFiles(piTuiDir, outdir, PI_TUI_NATIVE);

// THIRD-PARTY-NOTICES (published, git-ignored): every package esbuild bundled, plus photon, which
// is copied, not bundled, so esbuild's list leaves it out. esbuild's list is kept beside the
// unbundled output, which is not published, for the test that checks the notices against it.
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "bundle-metafile.json"), JSON.stringify(metafile));
// Pi's export template also vendors scripts, each named by the version in its banner.
const vendorDir = withPiPackageDir(piDir, piConfig.getExportTemplateDir);
const vendored = vendorScripts(PI_EXPORT_FILES.filter((file) => file.startsWith("vendor/")).map((file) => path.join(vendorDir, file)), root);
const notices = thirdPartyNotices([...packageDirsOf(Object.keys(metafile.inputs), root), photonDir], vendored);
fs.writeFileSync(path.join(root, "THIRD-PARTY-NOTICES"), notices.text);
console.log(`THIRD-PARTY-NOTICES: ${notices.packages.length} packages`);
if (notices.fallbacks.length > 0) {
  console.log(`No licence file; the standard text of the licence in package.json is used for ${notices.fallbacks.length}:`);
  for (const fallback of notices.fallbacks) console.log(`  ${fallback}`);
}
