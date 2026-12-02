// Which of the context files Pi's resource loader finds reach the model.
import path from "node:path";
import { mayBeSamePath, realPathSync, surelySamePath } from "./path-rule.ts";

/** A context file as Pi's resource loader gives it: its path and its text. */
export interface ContextFile {
  path: string;
  content: string;
}

/** The real path of the folder `dir` (path-rule.ts); its absolute spelling when that cannot be told. */
function realOrAsWritten(dir: string): string {
  try {
    return realPathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** `dir` and each folder above it, up to the root, as Pi's loader walks them. */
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
 * agent directory is dropped even when it is one of the ancestors. Folders are compared by the
 * path rule (path-rule.ts), so a link, a junction or an 8.3 short name names the same folder;
 * Pi's agent directory is also dropped by its spelling as given.
 */
export function projectInstructionFiles(found: readonly ContextFile[], cwd: string, agentDir: string): ContextFile[] {
  const agent = [path.resolve(agentDir), realOrAsWritten(agentDir)];
  const allowed = selfAndAncestors(cwd)
    .map(realOrAsWritten)
    .filter((dir) => !agent.some((spelling) => mayBeSamePath(spelling, dir)));
  return found.filter((file) => {
    const dir = realOrAsWritten(path.dirname(path.resolve(file.path)));
    return allowed.some((ancestor) => surelySamePath(ancestor, dir));
  });
}
