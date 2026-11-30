// The shell of Usher's shell tools is never one found in the working directory. Pi finds
// PowerShell (and, without Git Bash in Program Files, bash) with `where`, which on Windows looks
// in its own current directory first: a project holding pwsh.exe would have that file run as the
// shell. Run in a child process whose current directory is the working directory, as `usher code`
// runs, so `where` sees the folder as it would.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPowerShellConfig } from "@earendil-works/pi-coding-agent";
import { tempDir } from "./harness.ts";

const SHELL_ENV = pathToFileURL(fileURLToPath(new URL("../src/shell-env.ts", import.meta.url))).href;

const windows = { skip: process.platform !== "win32" && "only Windows' `where` looks in its current directory before PATH" };

const MARKER = "usher-shell-ran";

/** What one `powershell` tool call of Usher's tools returns, run in a child process in `dir`. */
function powershellCallIn(dir: string): string {
  const script = `
    const { shellTools } = await import(${JSON.stringify(SHELL_ENV)});
    const tools = await shellTools(process.cwd(), { getProviders: () => [] }, {});
    const powershell = tools.find((tool) => tool.name === "powershell");
    let seen;
    try {
      const result = await powershell.execute("call", { command: "Write-Output ${MARKER}" }, undefined, undefined, undefined);
      seen = "result: " + result.content.map((part) => part.text).join("");
    } catch (error) {
      seen = "error: " + error.message;
    }
    console.log(JSON.stringify(seen));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { cwd: dir, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1)!);
}

for (const name of ["pwsh.exe", "powershell.exe"]) {
  test(`a ${name} in the working directory is not run as the powershell tool's shell`, windows, (t) => {
    // Pi looks for powershell.exe only when it finds no PowerShell 7.
    if (name === "powershell.exe" && path.basename(getPowerShellConfig().shell).toLowerCase() === "pwsh.exe") {
      t.skip("PowerShell 7 is installed: Pi never looks for powershell.exe");
      return;
    }
    const dir = tempDir("shell-in-cwd");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // Without the file: the command runs in Pi's own PowerShell.
    assert.match(powershellCallIn(dir), new RegExp(`^result: ${MARKER}`));

    fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(dir, name));
    const seen = powershellCallIn(dir);

    // Refused before anything ran: no output of the copy precedes the line.
    assert.match(seen, new RegExp(`^error: Usher does not run a shell found in the working directory: .*\\\\${name.replace(".", "\\.")}$`, "i"));
  });
}
