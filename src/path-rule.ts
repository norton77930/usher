// The one rule for comparing paths: whether two paths are the same directory, or one lies inside
// the other. Both sides are compared by their real path, as the native resolver gives it: symbolic
// links and junctions followed, and on Windows 8.3 short names expanded and the on-disk letter
// case taken. A path that does not exist yet is its nearest existing ancestor's real path with the
// rest appended. On Windows only, the case of ASCII letters (A-Z) is ignored, as NTFS always
// ignores it; every other character must match exactly, since a fold JavaScript makes (KELVIN SIGN
// to k, say) may be one NTFS does not, and a part that does not exist yet has no on-disk case.
//
// Every place Usher compares paths uses it: the working directory check behind permission requests
// (working-directory.ts, which first rejects what Pi's normaliser rejects), the shell's
// direct-children check (shell-env.ts), context-file selection (instruction-files.ts), and the
// session reopen and /import checks (terminal.ts).
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const IS_WINDOWS = process.platform === "win32";

/** Whether looking up a path failed because it, or a folder on its way, does not exist. */
function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The real path of `target`, made absolute first: links resolved (and, on Windows, 8.3 short
 * names and letter case), with the part that does not exist yet appended to its nearest existing
 * ancestor. Throws when that cannot be told: a lookup error other than "does not exist", no
 * existing ancestor, or a link whose target is missing (lstat sees the link, realpath fails on it).
 */
export async function realPath(target: string): Promise<string> {
  const missing: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      // lstat, not stat: a link whose target is missing exists, so the realpath below fails on it.
      await fsp.lstat(current);
      break;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    current = parentOf(current, target, missing);
  }
  // The promise API's realpath is the native one: on Windows it also expands 8.3 short names.
  return path.join(await fsp.realpath(current), ...missing);
}

/** realPath, without waiting: for the checks that run where nothing can be awaited. */
export function realPathSync(target: string): string {
  const missing: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      fs.lstatSync(current);
      break;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    current = parentOf(current, target, missing);
  }
  return path.join(fs.realpathSync.native(current), ...missing);
}

/** The folder above `current`, with `current`'s name put first in `missing`; throws at the root. */
function parentOf(current: string, target: string, missing: string[]): string {
  const parent = path.dirname(current);
  if (parent === current) throw new Error(`no existing ancestor: ${target}`);
  missing.unshift(path.basename(current));
  return parent;
}

/** How a real path is compared: as written, without the case of ASCII letters on Windows. */
function key(p: string): string {
  return IS_WINDOWS ? p.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : p;
}

/**
 * Whether `target` is `root` or lies inside it, both already real paths (or both as written, when
 * a caller judges the spelling itself). Ignores the case of ASCII letters on Windows only.
 */
export function within(root: string, target: string): boolean {
  const rootKey = key(path.resolve(root));
  const targetKey = key(path.resolve(target));
  if (targetKey === rootKey) return true;
  return targetKey.startsWith(rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep);
}

/** Whether `a` and `b` are the same path, both already real paths (or both as written). */
export function samePath(a: string, b: string): boolean {
  return key(path.resolve(a)) === key(path.resolve(b));
}

/** Whether `a` and `b` are the same directory, real path to real path; false when either cannot be resolved. */
export function sameDirectory(a: string, b: string): boolean {
  try {
    return samePath(realPathSync(a), realPathSync(b));
  } catch {
    return false;
  }
}

/** Whether `target` is `folder` or lies inside it, real path to real path; false when either cannot be resolved. */
export function isInside(folder: string, target: string): boolean {
  try {
    return within(realPathSync(folder), realPathSync(target));
  } catch {
    return false;
  }
}
