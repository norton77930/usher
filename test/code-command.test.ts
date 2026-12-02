// `usher code` at the bin entry (dist/bin.js, built by `npm run build`), run as a real subprocess.
// A subprocess here never has a terminal: its stdin and stdout are pipes. The terminal interface
// itself is covered by terminal.test.ts.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BIN, startUsher } from "./bin-client.ts";
import { HALLPASS_INITIALIZE, tempDir } from "./harness.ts";

/** A preload that lists every module the bin loads (bin-loaded-modules.ts). */
const LOADED_MODULES = new URL("./bin-loaded-modules.ts", import.meta.url).href;

/** The terminal interface's module in the built output. */
const TERMINAL_MODULE = /\/dist\/terminal[^/]*\.js$/;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The URLs of the modules the process loaded after the preload. */
  loaded: string[];
}

/**
 * Run `usher <args>` with piped stdio and the module-listing preload, in fresh temp directories.
 * A `cwd` the caller passes is the caller's to clean up (it may need its permissions restored first).
 */
async function usher(t: { after: (fn: () => void) => void }, args: string[], stdin = "", ownCwd?: string): Promise<Run> {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("code-home");
  const cwd = ownCwd ?? tempDir("code-cwd");
  const list = path.join(home, "loaded-modules.txt");
  t.after(() => {
    for (const dir of ownCwd ? [home] : [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const child = spawn(process.execPath, ["--import", LOADED_MODULES, BIN, ...args], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: path.join(home, "pi-agent"),
      USHER_HOME: path.join(home, "usher"),
      USHER_TEST_LOADED_MODULES: list,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  child.stdin.on("error", () => undefined);
  child.stdin.end(stdin);
  const timer = setTimeout(() => child.kill(), 90_000);
  t.after(() => child.kill());
  const code = await exited;
  clearTimeout(timer);
  const loaded = fs.existsSync(list) ? fs.readFileSync(list, "utf8").split("\n").filter(Boolean) : [];
  return { code, stdout, stderr, loaded };
}

test("usher code without a terminal prints one line to stderr, exits non-zero and loads no terminal code", async (t) => {
  const run = await usher(t, ["code"]);
  assert.notEqual(run.code, 0, `exit code; stderr:\n${run.stderr}`);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr, "usher: usher code needs a terminal: run it in a terminal, not with its input or output piped or redirected.\n");
  assert.ok(run.loaded.some((url) => url.endsWith("/dist/cli.js")), "the preload sees Usher's modules");
  assert.deepEqual(run.loaded.filter((url) => TERMINAL_MODULE.test(url)), []);
});

test("usher code with an argument it does not take prints one line naming none of it and exits non-zero", async (t) => {
  for (const args of [["code", "sk-typed-in-the-wrong-place"], ["code", "--continue", "sk-typed-in-the-wrong-place"], ["code", "--Continue"], ["code", "-c"]]) {
    const run = await usher(t, args);
    assert.notEqual(run.code, 0, `exit code for ${args.join(" ")}; stderr:\n${run.stderr}`);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr, "usher: usher code takes no argument other than --continue.\n", args.join(" "));
  }
});

test("usher code --continue is taken, and without a terminal stops with the same one line and loads no terminal code", async (t) => {
  const run = await usher(t, ["code", "--continue"]);
  assert.notEqual(run.code, 0, `exit code; stderr:\n${run.stderr}`);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr, "usher: usher code needs a terminal: run it in a terminal, not with its input or output piped or redirected.\n");
  assert.deepEqual(run.loaded.filter((url) => TERMINAL_MODULE.test(url)), []);
});

/**
 * A temp directory whose entries the current user cannot list, restored in t.after so it can be removed.
 * Skips the test where that cannot be arranged (a POSIX root user is not stopped by the mode).
 */
function unreadableDir(t: { after: (fn: () => void) => void; skip: (why: string) => void }, prefix = "unreadable"): string | undefined {
  // The child reports its working directory as the system names it (on macOS the temp directory is a link).
  const dir = process.platform === "win32" ? tempDir(prefix) : fs.realpathSync.native(tempDir(prefix));
  if (process.platform === "win32") {
    const user = os.userInfo().username;
    execFileSync("icacls", [dir, "/deny", `${user}:(RD)`], { stdio: "ignore" });
    t.after(() => {
      execFileSync("icacls", [dir, "/remove:d", user], { stdio: "ignore" });
      fs.rmSync(dir, { recursive: true, force: true });
    });
  } else {
    // Entering stays allowed (a child process must start there); listing is what is denied.
    fs.chmodSync(dir, 0o300);
    t.after(() => {
      fs.chmodSync(dir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }
  try {
    fs.readdirSync(dir);
  } catch {
    return dir;
  }
  t.skip("this account is not stopped from listing a directory it was denied");
  return undefined;
}

test("usher code and usher code --continue in a directory that cannot be read print one line naming it, exit non-zero and load no terminal code", async (t) => {
  const dir = unreadableDir(t);
  if (dir === undefined) return;
  for (const args of [["code"], ["code", "--continue"]]) {
    const run = await usher(t, args, "", dir);
    assert.notEqual(run.code, 0, `exit code for ${args.join(" ")}; stderr:\n${run.stderr}`);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr, `usher: the directory ${dir} cannot be read.\n`, args.join(" "));
    assert.deepEqual(run.loaded.filter((url) => TERMINAL_MODULE.test(url)), []);
  }
});

test("the start-up failure line shows a bidi control in the directory's name as a visible escape", async (t) => {
  const dir = unreadableDir(t, "unreadable\u202e\u2066\u200f");
  if (dir === undefined) return;
  const run = await usher(t, ["code"], "", dir);
  assert.notEqual(run.code, 0, `exit code; stderr:\n${run.stderr}`);
  const shown = dir.replace(/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  assert.equal(run.stderr, `usher: the directory ${shown} cannot be read.\n`);
});

test("usher code in a directory that was deleted prints one clear line, exits non-zero and loads no terminal code", { skip: process.platform === "win32" ? "Windows cannot delete a directory in use" : false }, async (t) => {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("code-home");
  const parent = tempDir("code-deleted");
  const list = path.join(home, "loaded-modules.txt");
  t.after(() => {
    for (const dir of [home, parent]) fs.rmSync(dir, { recursive: true, force: true });
  });
  // The shell enters a directory, deletes it from under itself, then starts usher there.
  const script = 'mkdir gone && cd gone && rmdir ../gone && exec "$0" --import "$1" "$2" code';
  const child = spawn("sh", ["-c", script, process.execPath, LOADED_MODULES, BIN], {
    cwd: parent,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, "pi-agent"), USHER_HOME: path.join(home, "usher"), USHER_TEST_LOADED_MODULES: list },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  t.after(() => child.kill());
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.notEqual(code, 0, `exit code; stderr:\n${stderr}`);
  assert.equal(stdout, "");
  assert.equal(stderr, "usher: the current directory no longer exists. Change to a directory that does, then run usher code again.\n");
  const loaded = fs.existsSync(list) ? fs.readFileSync(list, "utf8").split("\n").filter(Boolean) : [];
  assert.deepEqual(loaded.filter((url) => TERMINAL_MODULE.test(url)), []);
});

test("usher with no arguments serves ACP without loading the terminal interface's code", async (t) => {
  const home = tempDir("noargs-home");
  const cwd = tempDir("noargs-cwd");
  const list = path.join(home, "loaded-modules.txt");
  t.after(() => {
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const bin = startUsher(t, home, { USHER_TEST_LOADED_MODULES: list }, LOADED_MODULES);
  await bin.call("initialize", HALLPASS_INITIALIZE);
  const created = await bin.call("session/new", { cwd, mcpServers: [] });
  const sessionId: string = created.result.sessionId;
  const turn = await bin.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] });
  assert.equal(turn.result?.stopReason, "end_turn", JSON.stringify(turn.error));
  assert.equal(await bin.close(), 0, `exit; stderr:\n${bin.stderr()}`);
  const loaded = fs.readFileSync(list, "utf8").split("\n").filter(Boolean);
  // Proof the list sees the no-argument path's own modules.
  assert.ok(loaded.some((url) => url.endsWith("/dist/adapter.js")), "the preload sees Usher's modules");
  assert.deepEqual(loaded.filter((url) => TERMINAL_MODULE.test(url)), []);
  assert.deepEqual(loaded.filter((url) => url.endsWith("/dist/cli.js")), [], "the command module is not loaded either");
});
