// Programs Pi starts by name alone in the terminal interface (rg, fd, git, where): found on PATH
// only, never in the folder they are started in, which Windows otherwise searches first. Run in a
// child process prepared as runTerminal prepares its own, so the environment and folders are real.
// The same in ACP, for MCP servers started by their command and for what Pi's shell tools start by
// name (`where`, which finds the shell), with the adapter served in this process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codingProfile } from "../src/profile.ts";
import { fakeMcpServer, fauxAssistantMessage, fauxToolCall, startHarness, tempDir, toolsOffered, type Harness } from "./harness.ts";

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

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** Run `body` as a process whose environment has no NoDefaultCurrentDirectoryInExePath, and whose PATH has Node's folder. */
async function withoutTheSetting<T>(body: () => Promise<T>): Promise<T> {
  const NAME = "NoDefaultCurrentDirectoryInExePath";
  const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
  const saved = { setting: process.env[NAME], path: process.env[pathKey] };
  delete process.env[NAME];
  process.env[pathKey] = [path.dirname(process.execPath), saved.path].filter(Boolean).join(path.delimiter);
  try {
    return await body();
  } finally {
    for (const [name, value] of [[NAME, saved.setting], [pathKey, saved.path]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The tools the model is offered on a prompt in `sessionId` of the open harness. */
async function offeredOnPrompt(sessionId: string): Promise<string[]> {
  let offered: string[] = [];
  h!.faux.setResponses([
    (context) => {
      offered = toolsOffered(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  await h!.prompt(sessionId, "What can you do?");
  return offered;
}

test("in ACP ripgrep and fd named alone are not taken from the folder they are started in", windows, async (t) => {
  const dir = tempDir("acp-programs");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const whoami = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");
  for (const name of ["rg.exe", "fd.exe"]) fs.copyFileSync(whoami, path.join(dir, name));
  const local = spawnSync(path.join(dir, "rg.exe"), [], { encoding: "utf8" }).stdout.trim();
  assert.ok(local, "the copy of whoami prints the user");

  await withoutTheSetting(async () => {
    // Serving ACP prepares this process; Pi's grep and find then start rg and fd by name, with the
    // searched folder as the `cwd` option.
    h = await startHarness({ profile: codingProfile, cwd: dir });
    for (const name of ["rg", "fd"]) {
      const output = spawnSync(name, [], { cwd: dir, encoding: "utf8", timeout: 10_000 }).stdout?.trim() ?? null;
      assert.notEqual(output, local, `${name}: the folder's own program ran`);
    }
  });
});

test("in ACP an MCP server started by its command is not taken from the working directory", windows, async (t) => {
  const cwd = tempDir("mcp-in-cwd");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  // A program of the command's name in the working directory: were it run, no MCP initialize would be answered.
  fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(cwd, "node.exe"));

  await withoutTheSetting(async () => {
    h = await startHarness({ profile: codingProfile, cwd });
    const server = fakeMcpServer();
    // The command by name alone: Node's folder is on PATH.
    const { sessionId } = await h.newSession({ mcpServers: [{ ...server.entry, command: "node" }] });

    const offered = await offeredOnPrompt(sessionId);
    assert.ok(offered.includes("mcp__fake__navigate"), "the server on PATH started and offered its tools");
    assert.equal(server.starts().length, 1);
  });
});

test("in ACP an MCP server command given by name does not run a script of that name in the working directory", windows, async (t) => {
  const cwd = tempDir("mcp-script-in-cwd");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  // Pi starts servers with cross-spawn, which looks in the working directory first, with every
  // PATHEXT extension, and runs a file that starts with `#!` through the program the line names.
  const mark = path.join(cwd, "node-cmd-ran.txt");
  fs.writeFileSync(path.join(cwd, "node.cmd"), `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran");
`);

  await withoutTheSetting(async () => {
    h = await startHarness({ profile: codingProfile, cwd });
    const server = fakeMcpServer();
    try {
      const { sessionId } = await h.newSession({ mcpServers: [{ ...server.entry, command: "node" }] });
      const offered = await offeredOnPrompt(sessionId);
      assert.ok(offered.includes("mcp__fake__navigate"), "the node on PATH started and offered its tools");
    } finally {
      // Checked first when the start-up failed too: the script's run is the reason.
      assert.equal(fs.existsSync(mark), false, "the node.cmd of the working directory ran");
    }
  });
});

test("in ACP an MCP server command that is not on PATH fails the session naming it, and nothing of its name in the working directory runs", windows, async (t) => {
  const cwd = tempDir("mcp-not-on-path");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const mark = path.join(cwd, "ran.txt");
  fs.writeFileSync(path.join(cwd, "usher-no-such-server.cmd"), `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran");\n`);

  await withoutTheSetting(async () => {
    h = await startHarness({ profile: codingProfile, cwd });
    const server = fakeMcpServer();
    const entry = {
      ...server.entry,
      command: "usher-no-such-server",
      args: ["--token-arg-4d1f"],
      env: [...server.entry.env, { name: "USHER_TEST_TOKEN", value: "fake-token-value-8c2e" }],
    };
    await assert.rejects(h.newSession({ mcpServers: [entry] }), (error: Error & { data?: { message?: string } }) => {
      assert.match(error.message, /"usher-no-such-server" was not found on PATH/);
      // The command as configured, and nothing else of the entry.
      for (const text of [error.message, error.data?.message ?? ""]) {
        assert.ok(!text.includes("--token-arg-4d1f") && !text.includes("fake-token-value-8c2e"), `no args or env values: ${text}`);
      }
      return true;
    });
  });
  assert.equal(fs.existsSync(mark), false, "the script of the working directory ran");
});

test("in ACP an MCP server command that is a .cmd file on PATH starts", windows, async (t) => {
  const bin = tempDir("mcp-cmd-on-path");
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, "usher-cmd-server.cmd"), `@"${process.execPath}" %*\r\n`);

  await withoutTheSetting(async () => {
    const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
    process.env[pathKey] = [bin, process.env[pathKey]].join(path.delimiter);
    h = await startHarness({ profile: codingProfile });
    const server = fakeMcpServer();
    const { sessionId } = await h.newSession({ mcpServers: [{ ...server.entry, command: "usher-cmd-server" }] });
    const offered = await offeredOnPrompt(sessionId);
    assert.ok(offered.includes("mcp__fake__navigate"), "the server started through the .cmd file offered its tools");
  });
});

test("in ACP an MCP server command that is an extensionless #! script on PATH starts", windows, async (t) => {
  const bin = tempDir("mcp-shebang-on-path");
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const fake = fileURLToPath(new URL("./fake-mcp-server.ts", import.meta.url));
  // No extension: cross-spawn runs it through the program its first line names, as it did before #52.
  fs.writeFileSync(path.join(bin, "usher-shebang-server"), `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(fake).href)});\n`);

  await withoutTheSetting(async () => {
    const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
    process.env[pathKey] = [bin, process.env[pathKey]].join(path.delimiter);
    h = await startHarness({ profile: codingProfile });
    const server = fakeMcpServer();
    const { sessionId } = await h.newSession({ mcpServers: [{ ...server.entry, command: "usher-shebang-server", args: [] }] });
    const offered = await offeredOnPrompt(sessionId);
    assert.ok(offered.includes("mcp__fake__navigate"), "the server started through the #! script offered its tools");
  });
});

test("in ACP an MCP server command is looked for on the PATH of the server's own env", windows, async (t) => {
  const bin = tempDir("mcp-cmd-on-own-path");
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, "usher-own-path-server.cmd"), `@"${process.execPath}" %*\r\n`);

  await withoutTheSetting(async () => {
    const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
    // Usher's own PATH does not hold bin; only the server's env does, in another spelling than Usher's.
    assert.ok(!process.env[pathKey]?.split(path.delimiter).includes(bin));
    h = await startHarness({ profile: codingProfile });
    const server = fakeMcpServer();
    const env = [...server.entry.env, { name: "PATH", value: [bin, process.env[pathKey]].join(path.delimiter) }];
    const { sessionId } = await h.newSession({ mcpServers: [{ ...server.entry, env, command: "usher-own-path-server" }] });
    const offered = await offeredOnPrompt(sessionId);
    assert.ok(offered.includes("mcp__fake__navigate"), "the server found on its own PATH offered its tools");
    assert.deepEqual(server.starts()[0]?.pathKeys, ["PATH"], "the server sees one PATH, the entry's");
  });
});

test("in ACP a shell tool does not run a `where` found in the process's folder, which Pi starts by name to find the shell", windows, async (t) => {
  const dir = tempDir("where-in-cwd");
  const home = process.cwd();
  t.after(() => {
    process.chdir(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Pi finds PowerShell by starting `where pwsh.exe`, by name alone, in the process's own folder.
  // This `where.exe` is Node, and its argument names a script in the folder: it leaves a mark when run.
  const mark = path.join(dir, "where-ran.txt");
  fs.copyFileSync(process.execPath, path.join(dir, "where.exe"));
  fs.writeFileSync(path.join(dir, "pwsh.exe"), `require("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran");\n`);

  await withoutTheSetting(async () => {
    h = await startHarness({ profile: codingProfile });
    const { sessionId } = await h.newSession();
    await h.agent.request("session/set_mode", { sessionId, modeId: "full-auto" });
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("powershell", { command: "Write-Output hi" }, { id: "call_p" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ]);
    process.chdir(dir);
    assert.equal((await h.prompt(sessionId, "Say hi")).stopReason, "end_turn");
  });

  assert.equal(fs.existsSync(mark), false, "the where.exe of the folder ran");
});
