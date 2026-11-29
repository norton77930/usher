// THIRD-PARTY-NOTICES for the bundle (scripts/bundle.mjs calls it): for each package whose files
// the bundle holds, its name, version and licence text.
//
// The licence text is the package's own licence file. A package that ships none gets the licence
// named in its package.json `license` field with the standard text of that licence
// (scripts/licenses/), and is marked as such in the notices and in `fallbacks`. A package with
// neither, or one that names a licence with no standard text here, fails the step. NOTICE and
// third-party notice files a package ships (or a directory of them) are added after its licence text.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LICENCE_FILE = /^(licen[cs]e|copying)([-._].*)?$/i;
const NOTICE_FILE = /^(notice|third[-_]party[-_]notices?)([-._].*)?$/i;
const STANDARD_TEXTS = ["MIT", "Apache-2.0"];
const RULE = "=".repeat(78);

/**
 * The package directories (absolute, under `root`) of esbuild's bundled input files, which are
 * relative to `root`: the directory after the last node_modules/ of each, in first-seen order.
 * Inputs outside node_modules (Usher's sources, esbuild's virtual modules) belong to no package.
 */
export function packageDirsOf(inputs, root) {
  const dirs = new Set();
  for (const input of inputs) {
    const parts = input.replace(/\\/g, "/").split("/");
    const at = parts.lastIndexOf("node_modules");
    if (at < 0 || parts[0] !== "node_modules") continue;
    const depth = parts[at + 1]?.startsWith("@") ? 2 : 1;
    dirs.add(path.join(root, ...parts.slice(0, at + 1 + depth)));
  }
  return [...dirs];
}

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n").trimEnd();

/** The files in `dir` whose names match `pattern`, sorted by name. */
function filesIn(dir, pattern) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * The NOTICE and third-party notice files in `dir`, relative to it: each such file, and each file
 * in such a directory (pi-mcp ships the licences of the code it vendors that way).
 */
function noticeFilesIn(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => NOTICE_FILE.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) =>
      entry.isFile() ? [entry.name] : entry.isDirectory() ? filesIn(path.join(dir, entry.name), /./).map((file) => `${entry.name}/${file}`) : [],
    );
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
    const licenceFiles = filesIn(dir, LICENCE_FILE);
    const sections = [];
    let fallback;
    if (licenceFiles.length > 0) {
      for (const file of licenceFiles) sections.push(`--- ${file} ---\n\n${read(path.join(dir, file))}`);
    } else if (licence && STANDARD_TEXTS.includes(licence)) {
      fallback = `${id} (${licence})`;
      const note =
        `The package ships no licence file. Its package.json names the licence ${licence}; the standard text of ` +
        `that licence follows. The package names no copyright holder, so no copyright line is quoted.`;
      sections.push(`${note}\n\n--- standard text of ${licence} ---\n\n${read(fileURLToPath(new URL(`./licenses/${licence}.txt`, import.meta.url)))}`);
    } else {
      missing.push(`${id} (${licence ? `licence "${licence}" has no standard text here` : "no licence field"})`);
      continue;
    }
    for (const file of noticeFilesIn(dir)) sections.push(`--- ${file} ---\n\n${read(path.join(dir, file))}`);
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
