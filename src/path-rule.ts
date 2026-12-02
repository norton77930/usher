// The one rule for comparing paths: whether two paths are the same directory, or one lies inside
// the other. Both sides are compared by their real path, as the native resolver gives it: symbolic
// links and junctions followed, and on Windows 8.3 short names expanded and the on-disk letter
// case taken. A path that does not exist yet is its nearest existing ancestor's real path with the
// rest appended, and that rest has no on-disk case. On Windows only, letter case is ignored in one
// of two ways, chosen by what a match decides:
// - "surely" (a match allows something): A-Z alone is folded, as NTFS always folds it; never looser
//   than NTFS, since a fold JavaScript makes (KELVIN SIGN to k, say) may be one NTFS does not.
// - "may be" (a match makes Usher ask or refuse): each character is uppercased, then lowercased.
//   NTFS joins names whose UTF-16 units its upcase table maps alike; this joins every pair Windows'
//   table joins (checked over the whole BMP) and more, such as KELVIN SIGN with k: only more asks.
//
// Every place Usher compares paths uses it: the working directory check behind permission requests
// (working-directory.ts, which first rejects what Pi's normaliser rejects), the shell's
// direct-children check (shell-env.ts), context-file selection (instruction-files.ts), the sign-in
// file's read errors (sign-ins.ts), and the session reopen and /import checks (terminal.ts).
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

/** How a path is compared where a match allows something: as written, with A-Z folded on Windows. */
function surelyKey(p: string): string {
  return IS_WINDOWS ? p.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : p;
}

/**
 * How a path is compared where a match makes Usher ask or refuse: on Windows each character
 * uppercased, then lowercased, one at a time, so that no fold depends on its neighbours (as a
 * final sigma's would) and a path's key begins with the key of each folder above it.
 */
function mayBeKey(p: string): string {
  return IS_WINDOWS ? Array.from(p, (character) => character.toUpperCase().toLowerCase()).join("") : p;
}

/** Whether `target` is `root` or lies inside it, compared by `key`. */
function withinBy(key: (p: string) => string, root: string, target: string): boolean {
  const rootKey = key(path.resolve(root));
  const targetKey = key(path.resolve(target));
  if (targetKey === rootKey) return true;
  return targetKey.startsWith(rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep);
}

/**
 * Whether `target` surely is `root` or lies inside it, both already real paths (or both as written,
 * when a caller judges the spelling itself): for a check whose match allows something.
 */
export function surelyWithin(root: string, target: string): boolean {
  return withinBy(surelyKey, root, target);
}

/** Whether `target` may be `root` or lie inside it, as surelyWithin: for a check whose match asks or refuses. */
export function mayBeWithin(root: string, target: string): boolean {
  return withinBy(mayBeKey, root, target);
}

/** Whether `a` and `b` surely are the same path, both already real paths (or both as written). */
export function surelySamePath(a: string, b: string): boolean {
  return surelyKey(path.resolve(a)) === surelyKey(path.resolve(b));
}

/** Whether `a` and `b` may be the same path, as surelySamePath: for a check whose match asks or refuses. */
export function mayBeSamePath(a: string, b: string): boolean {
  return mayBeKey(path.resolve(a)) === mayBeKey(path.resolve(b));
}

/** Whether `a` and `b` surely are the same directory, real path to real path; false when either cannot be resolved. */
export function surelySameDirectory(a: string, b: string): boolean {
  try {
    return surelySamePath(realPathSync(a), realPathSync(b));
  } catch {
    return false;
  }
}

/** Whether `target` may be `folder` or lie inside it, real path to real path; false when either cannot be resolved. */
export function mayBeInside(folder: string, target: string): boolean {
  try {
    return mayBeWithin(realPathSync(folder), realPathSync(target));
  } catch {
    return false;
  }
}
