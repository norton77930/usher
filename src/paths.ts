// Usher's own directories. Never the user's ~/.pi: Pi's auth file is the one exception, read
// through Pi (sign-ins.ts).
import os from "node:os";
import path from "node:path";

/** Usher's home: USHER_HOME, else ~/.usher. */
export function usherHome(): string {
  return process.env.USHER_HOME ?? path.join(os.homedir(), ".usher");
}
