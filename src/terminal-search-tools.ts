// Pi's grep and find tools run ripgrep (rg) and fd. Usher never downloads or ships them (Pi's
// download is off with PI_OFFLINE): the user installs them. At start the terminal interface looks
// for them as Pi's tools-manager does, and names the missing ones with how to install them.
//
// Pi looks first in its agent directory's `bin` (`rg` / `fd`, `.exe` on Windows), then runs each
// name it accepts (`rg`; `fd` or `fdfind`) without a shell. The terminal interface has such a name
// found on PATH only (terminal.ts findProgramsOnPathOnly), not in the folder it is started in, which
// Windows would search first. Without a shell, Windows finds only `.com` and `.exe` files on PATH,
// so a `.cmd` or `.bat` shim listed in PATHEXT does not count.
import path from "node:path";

export type SearchTool = "rg" | "fd";

/** The names Pi accepts for each tool on PATH. */
const NAMES: Readonly<Record<SearchTool, readonly string[]>> = { rg: ["rg"], fd: ["fd", "fdfind"] };

/** What the search needs: the platform, PATH and PATHEXT, Pi's `bin` folder and a file probe. */
export interface SearchToolLookup {
  platform: NodeJS.Platform;
  path: string | undefined;
  pathext: string | undefined;
  binDir: string;
  /** Whether `file` is an existing file. */
  isFile: (file: string) => boolean;
}

/** The tools Pi's grep and find would not find, in the order rg, fd. */
export function missingSearchTools(lookup: SearchToolLookup): SearchTool[] {
  return (["rg", "fd"] as const).filter((tool) => !found(tool, lookup));
}

function found(tool: SearchTool, { platform, path: searchPath, pathext, binDir, isFile }: SearchToolLookup): boolean {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  if (isFile(paths.join(binDir, `${tool}${windows ? ".exe" : ""}`))) return true;
  const dirs = (searchPath ?? "")
    .split(windows ? ";" : ":")
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const listed = (pathext ?? ".COM;.EXE").split(";").map((ext) => ext.trim().toLowerCase());
  const extensions = windows ? [".com", ".exe"].filter((ext) => listed.includes(ext)) : [""];
  return NAMES[tool].some((name) => dirs.some((dir) => extensions.some((ext) => isFile(paths.join(dir, `${name}${ext}`)))));
}

const WINGET_IDS: Readonly<Record<SearchTool, string>> = { rg: "BurntSushi.ripgrep.MSVC", fd: "sharkdp.fd" };
const SHOWN: Readonly<Record<SearchTool, string>> = { rg: "ripgrep (rg)", fd: "fd" };
const PACKAGE: Readonly<Record<SearchTool, string>> = { rg: "ripgrep", fd: "fd" };
const TOOL_USING: Readonly<Record<SearchTool, string>> = { rg: "grep", fd: "find" };

/** The notice naming the `missing` tools and how to install them, or undefined when none is. */
export function searchToolsNotice(missing: readonly SearchTool[], platform: NodeJS.Platform): string | undefined {
  if (missing.length === 0) return undefined;
  const both = missing.length > 1;
  const what = missing.map((tool) => SHOWN[tool]).join(" and ");
  const tools = missing.map((tool) => TOOL_USING[tool]).join(" and ");
  const install =
    platform === "win32"
      ? `Install ${both ? "them" : "it"} with: winget install ${missing.map((tool) => WINGET_IDS[tool]).join(" ")}`
      : `Install ${missing.map((tool) => PACKAGE[tool]).join(" and ")} with your system's package manager.`;
  return `${what} ${both ? "are" : "is"} not installed: the ${tools} tool${both ? "s" : ""} will not work without ${both ? "them" : "it"}. ${install}`;
}
