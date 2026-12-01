// THIRD-PARTY-NOTICES for the bundle (scripts/bundle.mjs calls it): for each package whose files
// the bundle holds, its name, version and licence text.
//
// The licence text is the package's own licence file. A package that ships none gets the licence
// named in its package.json `license` field with the standard text of that licence
// (scripts/licenses/), and is marked as such in the notices and in `fallbacks`; the note says who
// its package.json names as author, if anyone. A package with neither, or one that names a licence
// with no standard text here, fails the step. Only licence files at the package's root decide this.
//
// After its licence text come the package's other licence and notice files, wherever they sit in
// the package (outside a nested node_modules, which holds other packages): a package can ship the
// licence of code it vendors beside that code (undici's lib/web/fetch/LICENSE), and a directory of
// notices (pi-mcp's THIRD_PARTY_NOTICES/). A text identical to one already written for the
// package is written once.
//
// Pi's export template also ships scripts it vendors as minified files. Each names its library and
// version in its banner (vendorScripts): marked and marked-cjk-friendly must be among the packages
// at that version; highlight.js, vendored at another version than the one esbuild bundled, gets a
// section of its own with the licence text of the highlight.js package.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LICENCE_FILE = /^(licen[cs]e|copying)([-._].*)?$/i;
const NOTICE_FILE = /^(notice|third[-_]party[-_]notices?)([-._].*)?$/i;
/** Code, type and map files are never licence texts, even when named like one (license.js). */
const CODE_FILE = /\.([cm]?[jt]sx?|map|json)$/i;
const STANDARD_TEXTS = ["MIT", "Apache-2.0"];
const RULE = "=".repeat(78);

/**
 * The majors of highlight.js for which the licence text is verified identical to the LICENSE of the
 * npm package we read it from (10.7.3, which esbuild bundles; upstream's file at tag 11.9.0, which
 * Pi vendors, matches it ignoring line endings). Another major must be compared by hand first.
 */
export const HIGHLIGHT_VERIFIED_MAJORS = [10, 11];
const VERSION = String.raw`(\d+\.\d+\.\d+[\w.+-]*)`;
/** The scripts Pi's export template vendors, by file name: the library and the banner naming its version. */
const VENDORED_LIBRARIES = {
  "marked.min.js": { library: "marked", banner: new RegExp(String.raw`\bmarked v${VERSION}`) },
  "marked-cjk-friendly.min.js": { library: "marked-cjk-friendly", banner: new RegExp(String.raw`\bmarked-cjk-friendly v${VERSION}`) },
  "highlight.min.js": { library: "highlight.js", banner: new RegExp(String.raw`\bHighlight\.js v${VERSION}`, "i") },
};

/**
 * The package directories of esbuild's bundled input files, which are relative to `root` (and may
 * climb out of it with ../): the directory after the last node_modules/ of each, in first-seen
 * order. Inputs with no node_modules in their path (Usher's sources, esbuild's virtual modules)
 * belong to no package.
 */
export function packageDirsOf(inputs, root) {
  const dirs = new Set();
  for (const input of inputs) {
    if (!input.replace(/\\/g, "/").split("/").includes("node_modules")) continue;
    const parts = path.join(root, input).split(path.sep);
    const at = parts.lastIndexOf("node_modules");
    const depth = parts[at + 1]?.startsWith("@") ? 2 : 1;
    dirs.add(parts.slice(0, at + 1 + depth).join(path.sep));
  }
  return [...dirs];
}

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n").trimEnd();

/** The licence files at the root of `dir`, sorted by name. */
function rootLicenceFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENCE_FILE.test(entry.name) && !CODE_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Every licence and notice file in package `dir`, relative to it with / separators, sorted by
 * path: each file named like one, and each file in a directory named like a notice. A nested
 * node_modules is not entered.
 */
function licenceAndNoticeFiles(dir, rel = "", inNoticeDir = false) {
  const found = [];
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const file = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") found.push(...licenceAndNoticeFiles(dir, file, inNoticeDir || NOTICE_FILE.test(entry.name)));
    } else if (entry.isFile() && !CODE_FILE.test(entry.name) && (inNoticeDir || LICENCE_FILE.test(entry.name) || NOTICE_FILE.test(entry.name))) {
      found.push(file);
    }
  }
  return rel ? found : found.sort();
}

/** The `author` of a package.json as written there (`name <email> (url)` for an object), or undefined. */
function authorOf(manifest) {
  const author = manifest.author;
  if (typeof author === "string") return author.trim() || undefined;
  if (!author || typeof author !== "object" || typeof author.name !== "string" || !author.name.trim()) return undefined;
  return [author.name.trim(), author.email && `<${author.email}>`, author.url && `(${author.url})`].filter(Boolean).join(" ");
}

/**
 * What each of the minified scripts `files` (paths) vendors, from the banner at its top: `{ file,
 * library, version, licenceFile? }`. Fails, saying what to check, for a script whose banner has no
 * version or whose name is unknown here. For highlight.js it also checks that the banner's licence
 * is BSD-3-Clause and its major is in HIGHLIGHT_VERIFIED_MAJORS, and names
 * `node_modules/highlight.js/LICENSE` under `root` as `licenceFile`, failing when that is missing.
 */
export function vendorScripts(files, root) {
  return files.map((file) => {
    const known = VENDORED_LIBRARIES[path.basename(file)];
    if (!known) throw new Error(`${file} is a vendored script this build does not know: add it to VENDORED_LIBRARIES in scripts/notices.mjs`);
    const banner = fs.readFileSync(file, "utf8").slice(0, 2000);
    const version = known.banner.exec(banner)?.[1];
    if (!version) throw new Error(`${file}: no "${known.library} v<version>" in its banner (its first lines); check whether the file changed format, and update scripts/notices.mjs`);
    if (known.library !== "highlight.js") return { file, library: known.library, version };
    const licence = /License:\s*(\S+)/i.exec(banner)?.[1];
    if (licence !== "BSD-3-Clause") {
      throw new Error(`${file}: its banner names the licence ${licence ?? "(none)"}, not BSD-3-Clause; the notices carry the BSD-3-Clause text, so check the licence of the vendored highlight.js`);
    }
    const major = Number(version.split(".")[0]);
    if (!HIGHLIGHT_VERIFIED_MAJORS.includes(major)) {
      throw new Error(
        `${file}: highlight.js ${version}; the licence text was verified identical for majors ${HIGHLIGHT_VERIFIED_MAJORS.join(" and ")} only. ` +
          `Compare upstream's LICENSE at that tag with node_modules/highlight.js/LICENSE, then add the major to HIGHLIGHT_VERIFIED_MAJORS in scripts/notices.mjs`,
      );
    }
    const licenceFile = path.join(root, "node_modules", "highlight.js", "LICENSE");
    if (!fs.existsSync(licenceFile)) {
      throw new Error(`${licenceFile} is missing: the notices take the licence text of the vendored highlight.js ${version} from it; check that the highlight.js package is installed`);
    }
    return { file, library: known.library, version, licenceFile };
  });
}

/**
 * The notices for the packages in `dirs` and the scripts `vendored` (from vendorScripts): `text` (the file's content), `packages` (one
 * "name version" per package, sorted) and `fallbacks` (the packages given a standard text, as
 * "name version (licence)"). Throws, naming every package concerned, when one has no licence text,
 * and when a vendored script is of a library and version that neither the packages nor a section of
 * its own name (marked, marked-cjk-friendly).
 */
export function thirdPartyNotices(dirs, vendored = []) {
  const entries = new Map();
  const missing = [];
  for (const dir of dirs) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const id = `${manifest.name} ${manifest.version}`;
    if (entries.has(id)) continue;
    const licence = typeof manifest.license === "string" ? manifest.license : undefined;
    const licenceFiles = rootLicenceFiles(dir);
    const sections = [];
    const written = new Set();
    const addFile = (file) => {
      const digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex");
      if (written.has(digest)) return;
      written.add(digest);
      sections.push(`--- ${file} ---\n\n${read(path.join(dir, file))}`);
    };
    let fallback;
    if (licenceFiles.length > 0) {
      for (const file of licenceFiles) addFile(file);
    } else if (licence && STANDARD_TEXTS.includes(licence)) {
      fallback = `${id} (${licence})`;
      const author = authorOf(manifest);
      const note =
        `The package ships no licence file. Its package.json names the licence ${licence}; the standard text of ` +
        `that licence follows. ` +
        (author
          ? `Its package.json names the author: ${author}. It names no other copyright holder.`
          : `The package names no copyright holder, so no copyright line is quoted.`);
      sections.push(`${note}\n\n--- standard text of ${licence} ---\n\n${read(fileURLToPath(new URL(`./licenses/${licence}.txt`, import.meta.url)))}`);
    } else {
      missing.push(`${id} (${licence ? `licence "${licence}" has no standard text here` : "no licence field"})`);
      continue;
    }
    for (const file of licenceAndNoticeFiles(dir)) addFile(file);
    const header = `${id}\nLicence: ${licence ?? "see the licence file"}${fallback ? "\nLicence text: standard text (no licence file in the package)" : ""}`;
    entries.set(id, { text: `${RULE}\n${header}\n${RULE}\n\n${sections.join("\n\n")}`, fallback });
  }
  if (missing.length > 0) throw new Error(`No licence file and no usable licence field: ${missing.join("; ")}`);
  const unnamed = [];
  for (const { file, library, version, licenceFile } of vendored) {
    const id = `${library} ${version}`;
    if (entries.has(id)) continue;
    if (!licenceFile) {
      unnamed.push(`${id} (${path.basename(file)})`);
      continue;
    }
    const note =
      `This is the copy of ${library} vendored in Pi's export template (${path.basename(file)}), which Pi's HTML export reads from its ` +
      `package directory. Its banner names the licence BSD-3-Clause. The licence text below is the LICENSE of the ${library} package, ` +
      `the same text for this version.`;
    entries.set(id, { text: `${RULE}\n${id}\nLicence: BSD-3-Clause\n${RULE}\n\n${note}\n\n--- LICENSE ---\n\n${read(licenceFile)}` });
  }
  if (unnamed.length > 0) {
    throw new Error(`A vendored script whose library and version the notices do not name: ${unnamed.join("; ")}. Check that the package at that version is bundled`);
  }
  const ids = [...entries.keys()].sort();
  const preface =
    "THIRD-PARTY NOTICES\n\nThis package holds code from the packages below, bundled into its files. For each package: " +
    "its name, version and licence text.\n";
  return {
    text: [preface, ...ids.map((id) => entries.get(id).text)].join("\n\n") + "\n",
    packages: ids,
    fallbacks: ids.filter((id) => entries.get(id).fallback).map((id) => entries.get(id).fallback),
  };
}
