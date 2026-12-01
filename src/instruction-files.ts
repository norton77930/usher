// Which of the context files Pi's resource loader finds reach the model.
import path from "node:path";

/** A context file as Pi's resource loader gives it: its path and its text. */
export interface ContextFile {
  path: string;
  content: string;
}

/** Path comparison as the file system does it: Windows paths ignore case. */
function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** `dir` and each folder above it, up to the root. */
function selfAndAncestors(dir: string): string[] {
  const dirs = [];
  let current = path.resolve(dir);
  for (;;) {
    dirs.push(current);
    const parent = path.dirname(current);
    if (parent === current) return dirs;
    current = parent;
  }
}

/**
 * The project's instruction files out of what Pi's loader found for `cwd`: the files in `cwd` and
 * its ancestor folders, in Pi's order (outermost first). Any other file Pi loads is dropped: its
 * global context file in `agentDir`, and anything a later Pi version adds from elsewhere. Pi's
 * agent directory is dropped even when it is one of the ancestors.
 */
export function projectInstructionFiles(found: readonly ContextFile[], cwd: string, agentDir: string): ContextFile[] {
  const agent = path.resolve(agentDir);
  const allowed = selfAndAncestors(cwd).filter((dir) => !samePath(dir, agent));
  return found.filter((file) => {
    const dir = path.dirname(path.resolve(file.path));
    return allowed.some((ancestor) => samePath(ancestor, dir));
  });
}
