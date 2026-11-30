// Whether a file tool call stays inside the session's working directory. The permission gate asks
// before a call that does not (spec #22, "Outside the working directory"). Fail closed: anything
// that cannot be judged counts as outside.
//
// A call's target is resolved the way Pi 1.5.2's file tools resolve it (resolveToCwd and, for
// read, resolveReadPathAsync in dist/core/tools/path-utils.js and dist/utils/paths.js), then
// through links (the real path), and compared with the working directory's real path. A target
// that does not exist yet is judged by its nearest existing ancestor. Folders the caller names as
// always outside (Usher's home, the sign-in file's folder) count as outside wherever they are, and
// so does a search (grep, find) whose root contains one of them.
import { constants } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Pi's file tools and the input field that names where each reads, searches, lists or writes.
 * Nothing else in their input is a location: grep's `glob` and find's `pattern` only filter what
 * is found under that path, and grep's `pattern` is the text searched for. Without the field (or
 * with it empty), grep, find and ls work in the working directory.
 */
const PATH_FIELD: Readonly<Record<string, string>> = {
  read: "path",
  grep: "path",
  find: "path",
  ls: "path",
  edit: "path",
  write: "path",
};

/**
 * The file tools that read beneath their target: Pi's grep and find search every folder under it,
 * hidden ones included (`--hidden`). ls lists one level (names only) and read of a folder reads
 * nothing, so neither reveals what lies beneath a folder it names.
 */
const SEARCHES_BENEATH: ReadonlySet<string> = new Set(["grep", "find"]);

const IS_WINDOWS = process.platform === "win32";

/**
 * Whether the call of `toolName` with `input` reads or writes only inside `workingDirectory`, and
 * in none of `alwaysOutside` (absolute paths of folders, such as Usher's home, that count as
 * outside even where the working directory contains them). A search (grep, find) whose root
 * contains one of `alwaysOutside` does not stay inside either. A tool that is not one of Pi's file
 * tools names no path here: true. Never throws.
 */
export async function staysInWorkingDirectory(
  toolName: string,
  input: Record<string, unknown>,
  workingDirectory: string | undefined,
  alwaysOutside: readonly string[] = [],
): Promise<boolean> {
  if (!Object.hasOwn(PATH_FIELD, toolName)) return true;
  const searchesBeneath = SEARCHES_BENEATH.has(toolName);
  let target = input[PATH_FIELD[toolName]];
  if (target === undefined || target === "") {
    // No path: the tool works in the working directory itself, which a search judges as `.`, as Pi does.
    if (!searchesBeneath || alwaysOutside.length === 0) return true;
    target = ".";
  }
  if (typeof target !== "string" || workingDirectory === undefined) return false;
  try {
    return await isInside(target, workingDirectory, toolName === "read", searchesBeneath, alwaysOutside);
  } catch {
    return false;
  }
}

async function isInside(
  target: string,
  workingDirectory: string,
  isRead: boolean,
  searchesBeneath: boolean,
  alwaysOutside: readonly string[],
): Promise<boolean> {
  const root = await fsp.realpath(path.resolve(normalizeAsPi(workingDirectory, false)));
  let resolved = resolveAsPi(target, workingDirectory);
  // Before the file system is touched: read looks its target up first (readPathAsPi).
  checkPath(resolved);
  if (isRead) resolved = await readPathAsPi(resolved);
  const real = await realPath(resolved);
  if (!within(root, real)) return false;
  for (const folder of alwaysOutside) {
    if (await isIn(folder, resolved, real)) return false;
    if (searchesBeneath && (await contains(real, folder))) return false;
  }
  return true;
}

/**
 * Whether the search root `real` (a real path) is `folder` or one of its ancestors, compared real
 * path to real path (`folder` that does not exist yet as where it would be, under its nearest
 * existing ancestor). When `folder` cannot be resolved: true, so the search asks.
 */
async function contains(real: string, folder: string): Promise<boolean> {
  try {
    return within(real, await realPath(path.resolve(normalizeAsPi(folder, false))));
  } catch {
    return true;
  }
}

/**
 * Whether a target (`resolved` as the tool resolves it, `real` its real path) lies in `folder`:
 * compared real path to real path (`folder` resolved as a target is, so one that does not exist
 * yet is judged by its nearest existing ancestor). When `folder` cannot be resolved, by the paths
 * as written: a target under it counts as in it.
 */
async function isIn(folder: string, resolved: string, real: string): Promise<boolean> {
  const lexical = path.resolve(normalizeAsPi(folder, false));
  try {
    return within(await realPath(lexical), real);
  } catch {
    return within(lexical, resolved) || within(lexical, real);
  }
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Pi's normalizePath: `forTool` adds the options its file tools pass (unicode spaces, a leading `@`). */
function normalizeAsPi(input: string, forTool: boolean): string {
  let normalized = input;
  if (forTool) {
    normalized = normalized.replace(UNICODE_SPACES, " ");
    if (normalized.startsWith("@")) normalized = normalized.slice(1);
  }
  if (IS_WINDOWS) normalized = windowsShellPath(normalized);
  const home = os.homedir();
  if (normalized === "~") return home;
  if (normalized.startsWith("~/") || (IS_WINDOWS && normalized.startsWith("~\\"))) return path.join(home, normalized.slice(2));
  if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
  return normalized;
}

/** Pi's normalizeWindowsShellPath: a Git Bash, MSYS, Cygwin or WSL drive path as a Windows path. */
function windowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  return `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
}

/** Pi's resolveToCwd: the absolute path a file tool uses for `input` in `cwd`. */
export function resolveAsPi(input: string, cwd: string): string {
  const normalized = normalizeAsPi(input, true);
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(normalizeAsPi(cwd, false), normalized);
}

/**
 * Pi's resolveReadPathAsync: when `resolved` does not exist, read uses the first variant of it
 * that does (macOS screenshot names, NFD, curly apostrophes). `resolved` has passed checkPath; a
 * variant that would not is not looked up.
 */
async function readPathAsPi(resolved: string): Promise<string> {
  if (await exists(resolved)) return resolved;
  const nfd = resolved.normalize("NFD");
  const curly = (p: string) => p.replace(/'/g, "\u2019");
  for (const variant of [resolved.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, curly(resolved), curly(nfd)]) {
    if (variant !== resolved && passesCheck(variant) && (await exists(variant))) return variant;
  }
  return resolved;
}

function passesCheck(target: string): boolean {
  try {
    checkPath(target);
    return true;
  } catch {
    return false;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The real path of the absolute path `target`: links resolved (and, on Windows, 8.3 short names
 * and letter case), with the part that does not exist yet appended to its nearest existing
 * ancestor. Throws when that cannot be told safely.
 */
async function realPath(target: string): Promise<string> {
  checkPath(target);
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      // lstat, not stat: a link whose target is missing exists. realpath below then fails on it,
      // so writing through it (which would create its target) asks.
      await fsp.lstat(current);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`no existing ancestor: ${target}`);
    missing.unshift(path.basename(current));
    current = parent;
  }
  // The promise API's realpath is the native one: on Windows it also expands 8.3 short names.
  return path.join(await fsp.realpath(current), ...missing);
}

/** Throws for an absolute path that cannot be judged safely, before anything looks it up (checkWindowsPath). */
function checkPath(target: string): void {
  if (IS_WINDOWS) checkWindowsPath(target);
}

/**
 * Windows paths that cannot be judged safely, rejected before the file system is touched:
 * - a UNC or device path other than a local drive's `\\?\C:\` or `\\.\C:\` form (looking one up
 *   could reach a network server before the user is asked);
 * - a `:` after the drive (an alternate data stream);
 * - a name ending in a dot or space, which Node keeps but other programs (fd, ripgrep) may strip
 *   and so reach another file.
 */
function checkWindowsPath(target: string): void {
  let rest = target;
  if (rest.startsWith("\\\\")) {
    const local = /^\\\\[?.]\\[A-Za-z]:(?=\\|$)/.exec(rest);
    if (!local) throw new Error(`not a local drive path: ${target}`);
    rest = rest.slice(local[0].length - 2);
  }
  if (!/^[A-Za-z]:(\\|$)/.test(rest)) throw new Error(`not a drive path: ${target}`);
  const names = rest.slice(2).split("\\").filter((name) => name !== "");
  if (names.some((name) => name.includes(":") || name.endsWith(".") || name.endsWith(" "))) {
    throw new Error(`name Windows may read differently: ${target}`);
  }
}

/** Whether the path `target` is the path `root` or inside it; case-insensitive on Windows. */
function within(root: string, target: string): boolean {
  const key = (p: string) => (IS_WINDOWS ? p.toLowerCase() : p);
  const rootKey = key(root);
  const targetKey = key(target);
  if (targetKey === rootKey) return true;
  return targetKey.startsWith(rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep);
}
