// Usher's own version, from Usher's package.json. It is found by name in the nearest directory
// above this module that has it, so it is read the same from the sources, from the built output
// and from a bundled file wherever that sits in the package.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "@norton77930/usher";

/** The version in Usher's package.json, the first one named PACKAGE_NAME above `from`. */
export function usherVersion(from: string = import.meta.url): string {
  let dir = path.dirname(fileURLToPath(from));
  for (;;) {
    const file = path.join(dir, "package.json");
    if (fs.existsSync(file)) {
      const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; version?: string };
      if (manifest.name === PACKAGE_NAME && typeof manifest.version === "string") return manifest.version;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`Usher's package.json (${PACKAGE_NAME}) was not found above ${fileURLToPath(from)}.`);
    dir = parent;
  }
}
