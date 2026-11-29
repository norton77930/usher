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
 * The notices for the packages in `dirs`: `text` (the file's content), `packages` (one
 * "name version" per package, sorted) and `fallbacks` (the packages given a standard text, as
 * "name version (licence)"). Throws, naming every package concerned, when one has no licence text.
 */
export function thirdPartyNotices(dirs) {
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
