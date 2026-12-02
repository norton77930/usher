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
import { linkFolder, shortPath, tempDir } from "./harness.ts";

const SHELL_ENV = pathToFileURL(fileURLToPath(new URL("../src/shell-env.ts", import.meta.url))).href;
const TERMINAL = pathToFileURL(fileURLToPath(new URL("../src/terminal.ts", import.meta.url))).href;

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

test("a PowerShell in the working directory is refused when the working directory is named by a junction or its 8.3 short name", windows, (t) => {
  const dir = tempDir("shell-in-linked-cwd");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = path.join(dir, "real folder");
  fs.mkdirSync(real);
  // The name Pi looks for: pwsh.exe when PowerShell 7 is installed, else powershell.exe.
  const name = path.basename(getPowerShellConfig().shell);
  fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(real, name));
  const junction = path.join(dir, "junction");
  linkFolder(real, junction);
  const refused = new RegExp(`^error: Usher does not run a shell found in the working directory: .*\\\\${name.replace(".", "\\.")}$`, "i");

  assert.match(powershellCallIn(junction), refused, "through the junction");
  const short = shortPath(real);
  if (short.toLowerCase() === real.toLowerCase()) {
    t.diagnostic("no 8.3 short name differs from the long name here: only the junction was checked");
    return;
  }
  assert.match(powershellCallIn(short), refused, "through the 8.3 short name");
});

/**
 * Run `script` in a child process in `dir` as Pi would find bash without Git Bash in Program
 * Files: the two variables point at an empty folder, set inside the process (Windows resets them
 * for a child when they are set in its parent's environment). Returns the last line it prints, parsed.
 */
function withoutProgramFilesGitIn(dir: string, script: string): unknown {
  const empty = path.join(dir, "..", `${path.basename(dir)}-empty`);
  fs.mkdirSync(empty, { recursive: true });
  const prepared = `
    process.env.ProgramFiles = ${JSON.stringify(empty)};
    process.env["ProgramFiles(x86)"] = ${JSON.stringify(empty)};
    ${script}
  `;
  try {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", prepared], { cwd: dir, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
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

const PI_VARIABLES = ["PI_OFFLINE", "PI_SKIP_VERSION_CHECK", "PI_CODING_AGENT_DIR"];
const USHER_AGENT_DIR = "usher-agent-dir";

/**
 * Pi's three control variables as the terminal interface sets them (as runTerminal does), seen in
 * Usher's own environment, by one call of Usher's shell tool and by one `!` command (`user`, an
 * error's text when no bash was found). Run in a child process whose environment holds `before`'s
 * variables, the ones the user had set when Usher started.
 */
function piVariablesSeen(before: Record<string, string>): { own: string; tool: string; user: string } {
  const list = (variable: (name: string) => string) => PI_VARIABLES.map((name) => `${name}=[${variable(name)}]`).join(" ");
  const bashEcho = `echo "${list((name) => "$" + name)}"`;
  const onWindows = process.platform === "win32";
  const toolCommand = onWindows ? `Write-Output "${list((name) => "$env:" + name)}"` : bashEcho;
  const script = `
    const { setPiStartUpVariables, setPiAgentDir } = await import(${JSON.stringify(TERMINAL)});
    const { shellTools, userShellExtension } = await import(${JSON.stringify(SHELL_ENV)});
    const runtime = { getProviders: () => [] };
    setPiStartUpVariables();
    setPiAgentDir(${JSON.stringify(USHER_AGENT_DIR)});
    const seen = { own: ${JSON.stringify(PI_VARIABLES)}.map((name) => name + "=[" + process.env[name] + "]").join(" ") };
    const tool = (await shellTools(process.cwd(), runtime, {})).find((tool) => tool.name === ${JSON.stringify(onWindows ? "powershell" : "bash")});
    const result = await tool.execute("call", { command: ${JSON.stringify(toolCommand)} }, undefined, undefined, undefined);
    seen.tool = result.content.map((part) => part.text).join("").trim();
    let runner;
    (await userShellExtension(runtime))({ on: (event, handler) => event === "user_bash" && (runner = handler) });
    let output = "";
    try {
      await runner().operations.exec(${JSON.stringify(bashEcho)}, process.cwd(), { onData: (data) => (output += data) });
      seen.user = output.trim();
    } catch (error) {
      seen.user = "error: " + error.message;
    }
    console.log(JSON.stringify(seen));
  `;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PI_VARIABLES.includes(name.toUpperCase())));
  const dir = tempDir("pi-variables");
  try {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: dir,
      env: { ...env, ...before },
      encoding: "utf8",
      timeout: 60_000,
      killSignal: "SIGKILL",
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1)!);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("shell commands do not see the Pi variables Usher sets, though Usher's own Pi does", () => {
  const seen = piVariablesSeen({});

  assert.equal(seen.own, `PI_OFFLINE=[1] PI_SKIP_VERSION_CHECK=[1] PI_CODING_AGENT_DIR=[${USHER_AGENT_DIR}]`);
  const none = "PI_OFFLINE=[] PI_SKIP_VERSION_CHECK=[] PI_CODING_AGENT_DIR=[]";
  assert.equal(seen.tool, none, "the shell tool");
  if (!/No bash shell found/.test(seen.user)) assert.equal(seen.user, none, "a ! command");
});

test("shell commands get the Pi variables as the user had set them, though Usher's own Pi uses its own", () => {
  const seen = piVariablesSeen({ PI_OFFLINE: "0", PI_SKIP_VERSION_CHECK: "no", PI_CODING_AGENT_DIR: "users-agent-dir" });

  assert.equal(seen.own, `PI_OFFLINE=[1] PI_SKIP_VERSION_CHECK=[1] PI_CODING_AGENT_DIR=[${USHER_AGENT_DIR}]`);
  const users = "PI_OFFLINE=[0] PI_SKIP_VERSION_CHECK=[no] PI_CODING_AGENT_DIR=[users-agent-dir]";
  assert.equal(seen.tool, users, "the shell tool");
  if (!/No bash shell found/.test(seen.user)) assert.equal(seen.user, users, "a ! command");
});
