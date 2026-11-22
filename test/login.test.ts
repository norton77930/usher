// `usher login` through the built bin, with a temporary Pi agent directory (never the real ~/.pi)
// and fake keys only. A key is read from stdin, never from the command line, and never printed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./harness.ts"; // importing the harness also drops credential-like variables from this process's env

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const KEY = "sk-ant-api03-usher-login-check-3e8a5c1f9b07";

interface Run {
  code: number | null;
  output: string;
  piDir: string;
}

/**
 * Run `usher <args>` with `input` piped to stdin, in fresh temp directories, until it exits or
 * `until(output)` holds (then it is killed). The Pi agent directory is kept for the test to read.
 */
async function usher(t: { after: (fn: () => void) => void }, args: string[], input: string, until?: (output: string) => boolean): Promise<Run> {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("login-home");
  const piDir = path.join(home, "pi-agent");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [BIN, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: piDir, USHER_HOME: path.join(home, "usher") },
  });
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (d: string) => {
      output += d;
      if (until?.(output)) child.kill();
    });
  }
  child.stdin.write(input);
  if (!until) child.stdin.end();
  const timer = setTimeout(() => child.kill(), 90_000);
  const code = await exited;
  clearTimeout(timer);
  return { code, output, piDir };
}

function storedAuth(piDir: string): Record<string, { type: string; key?: string }> {
  return JSON.parse(fs.readFileSync(path.join(piDir, "auth.json"), "utf8"));
}

test("usher login <provider> stores a piped API key in Pi's auth file and never prints it", async (t) => {
  const run = await usher(t, ["login", "anthropic"], `${KEY}\n`);
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(storedAuth(run.piDir).anthropic, { type: "api_key", key: KEY });
  assert.match(run.output, /signed in to anthropic/);
  assert.ok(!run.output.includes(KEY), "the key is never printed");
});

test("a key on the command line is refused, not echoed and not stored", async (t) => {
  const run = await usher(t, ["login", "anthropic", KEY], "");
  assert.equal(run.code, 2);
  assert.match(run.output, /Usage:/);
  assert.ok(!run.output.includes(KEY));
  assert.ok(!fs.existsSync(path.join(run.piDir, "auth.json")), "nothing stored");
});

test("usher login refuses GitHub Copilot and the Codex CLI sign-in, saying why", async (t) => {
  const copilot = await usher(t, ["login", "github-copilot"], `${KEY}\n`);
  assert.equal(copilot.code, 1);
  assert.match(copilot.output, /does not sign in to github-copilot: .*Visual Studio Code/);
  const codex = await usher(t, ["login", "openai-codex"], `${KEY}\n`);
  assert.equal(codex.code, 1);
  assert.match(codex.output, /openai-codex has no API key sign-in, and Usher does not use a Codex CLI sign-in/);
  for (const [run, provider] of [[copilot, "github-copilot"], [codex, "openai-codex"]] as const) {
    assert.ok(!run.output.includes(KEY));
    // Opening Pi's auth storage may create an empty file; nothing is stored in it.
    const file = path.join(run.piDir, "auth.json");
    assert.equal(fs.existsSync(file) ? storedAuth(run.piDir)[provider] : undefined, undefined, "nothing stored");
    if (fs.existsSync(file)) assert.ok(!fs.readFileSync(file, "utf8").includes(KEY));
  }
});

test("usher login openai-chatgpt starts Sign in with ChatGPT as Usher", async (t) => {
  // Pi binds 127.0.0.1:1455 for the callback and prints the address before any network call;
  // the test stops the flow there.
  const run = await usher(t, ["login", "openai-chatgpt"], "", (output) => /https:\/\/\S+agent_name_hint=\S+/.test(output));
  const [url = ""] = /https:\/\/\S+/.exec(run.output) ?? [];
  assert.equal(new URL(url).searchParams.get("agent_name_hint"), "Usher", url);
  assert.match(new URL(url).searchParams.get("ext_agent_host_id") ?? "", /^urn:uuid:[0-9a-f-]{36}$/);
});

test("an unknown command prints the usage and exits 2", async (t) => {
  const run = await usher(t, ["stats"], "");
  assert.equal(run.code, 2);
  assert.match(run.output, /Usage:/);
});
