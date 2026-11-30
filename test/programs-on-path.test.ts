// Programs Pi starts by name alone in the terminal interface (rg, fd, git, where): found on PATH
// only, never in the folder they are started in, which Windows otherwise searches first. Run in a
// child process prepared as runTerminal prepares its own, so the environment and folders are real.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDir } from "./harness.ts";

const TERMINAL = pathToFileURL(fileURLToPath(new URL("../src/terminal.ts", import.meta.url))).href;

const windows = { skip: process.platform !== "win32" && "only Windows looks for a program named alone in the folder it is started in" };

test("in the terminal interface a program named alone is not taken from the folder it is started in", windows, (t) => {
  const dir = tempDir("programs");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const whoami = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");
  for (const name of ["rg.exe", "git.exe"]) fs.copyFileSync(whoami, path.join(dir, name));
  // What the copied program prints when it runs.
  const local = spawnSync(path.join(dir, "rg.exe"), [], { encoding: "utf8" }).stdout.trim();
  assert.ok(local, "the copy of whoami prints the user");

  // In the folder (as Pi's start-up check for rg and fd runs), then from elsewhere with the folder
  // as the `cwd` option (as Pi's grep runs rg).
  const script = `
    const { spawnSync } = await import("node:child_process");
    const { findProgramsOnPathOnly } = await import(${JSON.stringify(TERMINAL)});
    findProgramsOnPathOnly();
    const dir = process.cwd();
    const seen = {};
    for (const name of ["rg", "git"]) seen[name + " in the folder"] = spawnSync(name, [], { encoding: "utf8", timeout: 10000 }).stdout?.trim() ?? null;
    process.chdir(${JSON.stringify(path.dirname(dir))});
    for (const name of ["rg", "git"]) seen[name + " with cwd"] = spawnSync(name, [], { cwd: dir, encoding: "utf8", timeout: 10000 }).stdout?.trim() ?? null;
    console.log(JSON.stringify(seen));
  `;
  // Without the variable a user may have set for themselves: the preparation must set it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "nodefaultcurrentdirectoryinexepath"));
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  const seen: Record<string, string | null> = JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1)!);
  assert.deepEqual(Object.keys(seen), ["rg in the folder", "git in the folder", "rg with cwd", "git with cwd"]);
  for (const [how, output] of Object.entries(seen)) assert.notEqual(output, local, `${how}: the folder's own program ran`);
});
