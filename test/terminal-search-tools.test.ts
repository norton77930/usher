// The start-up check for ripgrep and fd (terminal-search-tools.ts), on made-up file systems.
import assert from "node:assert/strict";
import { test } from "node:test";
import { missingSearchTools, searchToolsNotice, type SearchToolLookup } from "../src/terminal-search-tools.ts";

function windows(files: string[], path = "C:\\Windows;\"C:\\Tools\\bin\";C:\\Users\\me\\bin", pathext = ".COM;.EXE;.BAT;.CMD"): SearchToolLookup {
  const present = new Set(files.map((file) => file.toLowerCase()));
  return { platform: "win32", path, pathext, binDir: "C:\\Users\\me\\.usher\\pi-agent\\bin", isFile: (file) => present.has(file.toLowerCase()) };
}

function posix(files: string[]): SearchToolLookup {
  const present = new Set(files);
  return { platform: "linux", path: "/usr/local/bin:/usr/bin", pathext: undefined, binDir: "/home/me/.usher/pi-agent/bin", isFile: (file) => present.has(file) };
}

test("on Windows rg and fd are found as .exe in a PATH folder, a quoted one included, or in Pi's bin folder", () => {
  assert.deepEqual(missingSearchTools(windows(["C:\\Tools\\bin\\rg.exe", "C:\\Users\\me\\bin\\fd.exe"])), []);
  assert.deepEqual(missingSearchTools(windows(["C:\\Users\\me\\.usher\\pi-agent\\bin\\rg.exe", "C:\\Windows\\fd.com"])), []);
});

test("on Windows a .cmd shim, a file without extension or nothing at all counts as missing", () => {
  assert.deepEqual(missingSearchTools(windows(["C:\\Tools\\bin\\rg.cmd", "C:\\Tools\\bin\\fd"])), ["rg", "fd"]);
  assert.deepEqual(missingSearchTools(windows([], undefined as unknown as string, undefined as unknown as string)), ["rg", "fd"]);
  assert.deepEqual(missingSearchTools(windows(["C:\\Tools\\bin\\rg.exe"])), ["fd"]);
});

test("elsewhere fd is also found as fdfind, and Pi's bin folder counts", () => {
  assert.deepEqual(missingSearchTools(posix(["/usr/bin/rg", "/usr/bin/fdfind"])), []);
  assert.deepEqual(missingSearchTools(posix(["/home/me/.usher/pi-agent/bin/fd"])), ["rg"]);
});

test("the notice names what is missing, what will not work and how to install only the missing ones", () => {
  assert.equal(searchToolsNotice([], "win32"), undefined);
  assert.equal(
    searchToolsNotice(["rg", "fd"], "win32"),
    "ripgrep (rg) and fd are not installed: the grep and find tools will not work without them. Install them with: winget install BurntSushi.ripgrep.MSVC sharkdp.fd",
  );
  assert.equal(
    searchToolsNotice(["fd"], "win32"),
    "fd is not installed: the find tool will not work without it. Install it with: winget install sharkdp.fd",
  );
  assert.equal(
    searchToolsNotice(["rg"], "linux"),
    "ripgrep (rg) is not installed: the grep tool will not work without it. Install ripgrep with your system's package manager.",
  );
});
