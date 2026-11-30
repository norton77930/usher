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

const SIGN_INS = pathToFileURL(fileURLToPath(new URL("../src/sign-ins.ts", import.meta.url))).href;

/**
 * Run `script` in a child process in `dir` as Pi would find bash without Git Bash in Program
 * Files: the two variables point at an empty folder, set inside the process (Windows resets them
 * for a child when they are set in its parent's environment). Returns the last line it prints, parsed.
 */
function withoutProgramFilesGitIn(dir: string, script: string, env: NodeJS.ProcessEnv = process.env): unknown {
  const empty = path.join(dir, "..", `${path.basename(dir)}-empty`);
  fs.mkdirSync(empty, { recursive: true });
  const prepared = `
    process.env.ProgramFiles = ${JSON.stringify(empty)};
    process.env["ProgramFiles(x86)"] = ${JSON.stringify(empty)};
    ${script}
  `;
  try {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", prepared], { cwd: dir, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1)!);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
}

/**
 * What one call of Usher's `bash` tool and one `!` command of the terminal interface (its
 * `user_bash` runner) give, run in a child process in `dir` without Git Bash in Program Files.
 */
function bashCallsIn(dir: string): { tool: string; user: string } {
  const script = `
    const { shellTools, userShellExtension } = await import(${JSON.stringify(SHELL_ENV)});
    const runtime = { getProviders: () => [] };
    const seen = {};
    const bash = (await shellTools(process.cwd(), runtime, {})).find((tool) => tool.name === "bash");
    try {
      const result = await bash.execute("call", { command: "echo ${MARKER}" }, undefined, undefined, undefined);
      seen.tool = "result: " + result.content.map((part) => part.text).join("");
    } catch (error) {
      seen.tool = "error: " + error.message;
    }
    let runner;
    (await userShellExtension(runtime))({ on: (event, handler) => event === "user_bash" && (runner = handler) });
    let output = "";
    try {
      const { exitCode } = await runner().operations.exec("echo ${MARKER}", process.cwd(), { onData: (data) => (output += data) });
      seen.user = "exit " + exitCode + ": " + output;
    } catch (error) {
      seen.user = "error: " + error.message;
    }
    console.log(JSON.stringify(seen));
  `;
  return withoutProgramFilesGitIn(dir, script) as { tool: string; user: string };
}

test("without Git Bash in Program Files, a bash.exe in the working directory is not run by the bash tool or a ! command", windows, (t) => {
  const dir = tempDir("bash-in-cwd");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Without the file: both run in the bash `where` finds, the path that was checked.
  const before = bashCallsIn(dir);
  if (/No bash shell found/.test(before.tool)) {
    t.skip("no bash on PATH: Pi has no bash to find without Program Files");
    return;
  }
  assert.match(before.tool, new RegExp(`^result: ${MARKER}`));
  assert.match(before.user, new RegExp(`^exit 0: ${MARKER}`));

  fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(dir, "bash.exe"));
  const seen = bashCallsIn(dir);

  // Refused before anything ran: no output of the copy precedes the line.
  const refused = /^error: Usher does not run a shell found in the working directory: .*\\bash\.exe$/i;
  assert.match(seen.tool, refused);
  assert.match(seen.user, refused);
});

test("an API key stored as a command is not resolved with a bash found in the working directory, and the refusal is noted", windows, (t) => {
  const dir = tempDir("command-key");
  const agentDir = tempDir("command-key-agent");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  // Not a credential: a command any shell prints the same.
  fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "!echo usher-key" } }));
  // The file put in the folder below is a copy of Node; this preload, which the child's own children
  // get, makes it print a line of its own when it runs, whatever its arguments.
  const preload = path.join(agentDir, "copy-ran.cjs");
  fs.writeFileSync(preload, 'process.stdout.write("copy-ran"); process.exit(0);\n');
  const script = `
    process.env.NODE_OPTIONS = ${JSON.stringify(`--require ${JSON.stringify(preload)}`)};
    const { openUsherModels } = await import(${JSON.stringify(SIGN_INS)});
    const { credentials } = await openUsherModels({ refreshOnCreate: false });
    const credential = await credentials.read("openai");
    console.log(JSON.stringify({ key: credential?.key ?? null, refused: await credentials.refusedSignIns() }));
  `;
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" };
  type Seen = { key: string | null; refused: { providerId: string; reason: string }[] };

  // Without the file: resolved as Pi resolves it (with the bash `where` finds, or Pi's default shell).
  const before = withoutProgramFilesGitIn(dir, script, env) as Seen;
  assert.deepEqual(before, { key: "usher-key", refused: [] });

  fs.copyFileSync(process.execPath, path.join(dir, "bash.exe"));
  const seen = withoutProgramFilesGitIn(dir, script, env) as Seen;

  // The copy never ran (its line would be the key), and the reason names it.
  assert.equal(seen.key, null);
  assert.equal(seen.refused.length, 1);
  assert.equal(seen.refused[0]!.providerId, "openai");
  assert.match(seen.refused[0]!.reason, /^an API key stored as a command, as Usher does not run a shell found in the working directory: .*\\bash\.exe$/i);
});
