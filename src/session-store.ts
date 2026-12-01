// Session stores: where a profile's session files live under Usher's Pi agent directory
// (profile.ts SessionStoreLayout). A flat store holds `<dir>/<session id>.jsonl` (the browser
// profile, as in 0.3.0); a grouped store holds `<dir>/<working directory key>/<session id>.jsonl`
// (the coding profile; the sessions the terminal interface starts are named by Pi,
// `<timestamp>_<session id>.jsonl`, in the same folder). Each lookup reads one store only, so an id
// of another store is not found.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { codingProfile, type SessionStoreLayout } from "./profile.ts";

/**
 * The folder name of a working directory in a grouped store. The directory is made absolute and
 * resolved through links (symbolic links and junctions; on Windows also 8.3 short names and the
 * on-disk letter case); a directory that cannot be resolved keeps its absolute spelling. On
 * Windows the result is lowercased, as its file systems ignore case. The name is the directory's
 * last segment, for a reader, and a hash of the whole resolved path, which tells directories apart.
 */
export function workingDirectoryKey(workingDirectory: string): string {
  let resolved = path.resolve(workingDirectory);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Missing or unreadable: judged by its absolute spelling.
  }
  if (process.platform === "win32") resolved = resolved.toLowerCase();
  const hash = crypto.createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  const name = path.basename(resolved).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40) || "root";
  return `${name}-${hash}`;
}

/** The folder a new session started in `workingDirectory` is written to. */
export function newSessionDir(agentDir: string, layout: SessionStoreLayout, workingDirectory: string): string {
  const root = path.join(agentDir, layout.dir);
  return layout.groupByWorkingDirectory ? path.join(root, workingDirectoryKey(workingDirectory)) : root;
}

/**
 * The file of the stored session `sessionId` (an id Usher hands out). A flat store gives the one
 * path it could be at, whether or not it exists; a grouped store gives the file a working
 * directory's folder holds, or undefined when none does.
 */
export function storedSessionFile(agentDir: string, layout: SessionStoreLayout, sessionId: string): string | undefined {
  const root = path.join(agentDir, layout.dir);
  const name = `${sessionId}.jsonl`;
  if (!layout.groupByWorkingDirectory) return path.join(root, name);
  for (const group of entriesOf(root)) {
    if (!group.isDirectory()) continue;
    const file = path.join(root, group.name, name);
    if (fs.existsSync(file)) return file;
  }
  return undefined;
}

/**
 * A session file a working directory's folder of the coding store may hold: Usher's
 * `<session id>.jsonl`, or `<timestamp>_<session id>.jsonl` as Pi names the sessions the terminal
 * interface starts (its first one, /new, /fork) in the folder of the session it replaces.
 */
const CODING_SESSION_FILE = /^(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** The id of the latest coding session of `workingDirectory`, as latestStoredCodingSession says. */
export function latestCodingSession(agentDir: string, workingDirectory: string): string | undefined {
  return latestStoredCodingSession(agentDir, workingDirectory)?.id;
}

/**
 * The id and file of the latest coding session of `workingDirectory` (keyed as workingDirectoryKey
 * says), or undefined when it has none. Latest: the session file written to last (its modification
 * time, so the session last used, not the one last created); on a tie, the later id. Sessions of
 * other working directories are never returned.
 */
export function latestStoredCodingSession(agentDir: string, workingDirectory: string): { id: string; file: string } | undefined {
  const group = newSessionDir(agentDir, codingProfile.sessionStore, workingDirectory);
  let latest: { id: string; file: string; modified: number } | undefined;
  for (const entry of entriesOf(group)) {
    const id = entry.isFile() ? CODING_SESSION_FILE.exec(entry.name)?.[1] : undefined;
    if (!id) continue;
    const file = path.join(group, entry.name);
    let modified: number;
    try {
      modified = fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if (!latest || modified > latest.modified || (modified === latest.modified && id > latest.id)) latest = { id, file, modified };
  }
  return latest && { id: latest.id, file: latest.file };
}

/** The entries of folder `dir`; none when it does not exist. */
function entriesOf(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
