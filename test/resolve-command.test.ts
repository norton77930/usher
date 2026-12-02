// resolveCommand and serverEnv of src/mcp-servers.ts: where an MCP server's command named alone
// is looked for on Windows, with real files in temp folders. The server's own environment decides
// (PATH, PATHEXT), spelled in any case, as the child it starts sees it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveCommand, serverEnv } from "../src/mcp-servers.ts";
import { tempDir } from "./harness.ts";

const windows = { skip: process.platform !== "win32" && "resolution by PATH and PATHEXT is Windows' own" };

/** A temp folder (name with a space, as Program Files has) holding the given empty files. */
function folderWith(t: { after(fn: () => void): void }, ...files: string[]): string {
  const dir = path.join(tempDir("resolve"), "Program Files");
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));
  for (const file of files) fs.writeFileSync(path.join(dir, file), "");
  return dir;
}

/** What resolveCommand finds, lowercased: the extension comes spelled as PATHEXT has it. */
function found(command: string, env: Record<string, string>): string | undefined {
  return resolveCommand(command, env, "win32")?.toLowerCase();
}

/** The file `name` of `dir`, lowercased. */
function at(dir: string, name: string): string {
  return path.join(dir, name).toLowerCase();
}

test("a PATH of the entry's env replaces the inherited Path of another spelling", windows, (t) => {
  const dir = folderWith(t, "tool.cmd");
  const env = serverEnv([{ name: "PATH", value: dir }], { Path: "C:\\Windows\\System32", FOO: "1" }, "win32");
  assert.deepEqual(Object.keys(env).filter((name) => name.toLowerCase() === "path"), ["PATH"], "one key for the name");
  assert.equal(env.FOO, "1");
  assert.equal(found("tool", env), at(dir, "tool.cmd"));
});

test("on other systems the entry's env does not replace a name of another case", () => {
  const env = serverEnv([{ name: "PATH", value: "/a" }], { Path: "/b" }, "linux");
  assert.deepEqual(env, { Path: "/b", PATH: "/a" });
});

test("PATHEXT of any spelling decides the extensions", windows, (t) => {
  const dir = folderWith(t, "tool.cmd", "tool.exe");
  assert.equal(found("tool", { Path: dir, pathext: ".CMD;.EXE" }), at(dir, "tool.cmd"));
  assert.equal(found("tool", { Path: dir, PATHEXT: ".EXE;.CMD" }), at(dir, "tool.exe"));
  assert.equal(found("tool", { Path: dir, PATHEXT: ".BAT" }), undefined);
});

test("a PATH entry in quotes, empty, or relative", windows, (t) => {
  const dir = folderWith(t, "tool.cmd");
  assert.equal(found("tool", { Path: `;;"${dir}"` }), at(dir, "tool.cmd"), "quoted, after empty ones");
  // Relative: taken from Usher's own folder, not from anywhere the server is started in.
  assert.equal(found("tool", { Path: path.relative(process.cwd(), dir) }), at(dir, "tool.cmd"));
  assert.equal(found("tool", { Path: "" }), undefined, "an empty PATH holds nothing");
  assert.equal(found("tool", {}), undefined, "no PATH holds nothing");
});

test("a PATH entry relative to another drive is taken from that drive's current folder, not Usher's own", windows, (t) => {
  const dir = folderWith(t, "tool.cmd");
  const drive = path.parse(dir).root.slice(0, 2);
  if (drive.toLowerCase() === path.parse(process.cwd()).root.slice(0, 2).toLowerCase()) {
    t.skip("the temp folder is on Usher's own drive");
    return;
  }
  // As Windows resolves `X:folder`: from X:'s current folder (the hidden =X: variable), else its root.
  const base = process.env[`=${drive.toUpperCase()}`] ?? `${drive}\\`;
  const entry = `${drive}${path.relative(base, dir)}`;
  assert.ok(!path.isAbsolute(entry), `${entry} is drive-relative`);
  assert.equal(found("tool", { Path: entry }), at(dir, "tool.cmd"));
});

test("a command with an extension and no separator is found as it is named", windows, (t) => {
  const dir = folderWith(t, "node.exe");
  assert.equal(found("node.exe", { Path: dir }), at(dir, "node.exe"));
});

test("a file of the name alone (an extensionless #! script) is found after every PATHEXT name, as cross-spawn finds it", windows, (t) => {
  const bare = folderWith(t, "tool");
  const withExtension = path.join(path.dirname(bare), "Other");
  fs.mkdirSync(withExtension);
  fs.writeFileSync(path.join(withExtension, "tool.cmd"), "");
  assert.equal(found("tool", { Path: bare }), at(bare, "tool"), "the name alone");
  assert.equal(found("tool", { Path: [bare, withExtension].join(";") }), at(withExtension, "tool.cmd"), "a PATHEXT name in a later folder first");
});

test("a command with a drive, a folder or a separator is returned as given", () => {
  assert.equal(resolveCommand("C:x", { Path: "C:\\nowhere" }, "win32"), "C:x");
  assert.equal(resolveCommand(".\\x", { Path: "C:\\nowhere" }, "win32"), ".\\x");
  assert.equal(resolveCommand("a/x", { Path: "C:\\nowhere" }, "win32"), "a/x");
});

test("a command on another system is returned as given", () => {
  assert.equal(resolveCommand("tool", { PATH: "/nowhere" }, "linux"), "tool");
});

test("a PATH folder whose name has a space", windows, (t) => {
  const dir = folderWith(t, "npx.cmd");
  assert.ok(dir.includes(" "));
  assert.equal(found("npx", { Path: `C:\\nowhere;${dir}` }), at(dir, "npx.cmd"));
});

test("a PATH entry that cannot be read is skipped, as which did", windows, (t) => {
  const dir = folderWith(t, "tool.cmd");
  // An entry statSync fails on with something other than ENOENT and ENOTDIR (as access denied does).
  const unreadable = "C:\\bad\0folder";
  assert.throws(() => fs.statSync(path.join(unreadable, "tool.CMD"), { throwIfNoEntry: false }), "the entry is one that makes statSync throw");
  assert.equal(found("tool", { Path: [unreadable, dir].join(";") }), at(dir, "tool.cmd"));
});
