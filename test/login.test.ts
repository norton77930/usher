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
 * `until(output)` holds (then it is killed). The Pi agent directory is kept for the test to read;
 * with `auth`, Pi's auth file holds it before the run. `extra`: environment added, a module
 * preloaded into the bin, and with `emptyPiDir` the Pi agent directory made (empty) before the run.
 */
async function usher(
  t: { after: (fn: () => void) => void },
  args: string[],
  input: string,
  until?: (output: string) => boolean,
  auth?: Record<string, unknown> | string,
  extra: { env?: Record<string, string>; preload?: string; emptyPiDir?: boolean } = {},
): Promise<Run> {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("login-home");
  const piDir = path.join(home, "pi-agent");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (extra.emptyPiDir) fs.mkdirSync(piDir, { recursive: true });
  if (auth) {
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(path.join(piDir, "auth.json"), typeof auth === "string" ? auth : JSON.stringify(auth));
  }
  const child = spawn(process.execPath, [...(extra.preload ? ["--import", extra.preload] : []), BIN, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: piDir, USHER_HOME: path.join(home, "usher"), ...extra.env },
  });
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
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

test("usher login leaves another tool's refused sign-in in place unless --replace is given", async (t) => {
  // Pi keeps one credential per provider; a Claude Pro/Max sign-in there belongs to the Pi CLI.
  const claude = { type: "oauth", access: "sk-ant-oat01-usher-login-keep-2d7f", refresh: "r", expires: Date.now() + 3600_000 };
  const kept = await usher(t, ["login", "anthropic"], `${KEY}\n`, undefined, { anthropic: claude });
  assert.equal(kept.code, 1, kept.output);
  assert.match(kept.output, /belongs to another tool/);
  assert.match(kept.output, /Usher will not replace it/);
  assert.match(kept.output, /usher login anthropic --replace/);
  assert.match(kept.output, /API key environment variable/);
  assert.deepEqual(storedAuth(kept.piDir).anthropic, claude, "the stored sign-in is left as it was");
  assert.ok(!kept.output.includes(KEY) && !kept.output.includes(claude.access), "no credential printed");

  const replaced = await usher(t, ["login", "anthropic", "--replace"], `${KEY}\n`, undefined, { anthropic: claude });
  assert.equal(replaced.code, 0, replaced.output);
  assert.deepEqual(storedAuth(replaced.piDir).anthropic, { type: "api_key", key: KEY });
  assert.ok(!replaced.output.includes(KEY) && !replaced.output.includes(claude.access), "no credential printed");
});

test("usher login refuses a pasted Claude Pro/Max token, says why, and neither stores nor echoes it", async (t) => {
  const token = "sk-ant-oat01-usher-login-paste-6b1e";
  const run = await usher(t, ["login", "anthropic"], `${token}\n`);
  assert.equal(run.code, 1, run.output);
  assert.match(run.output, /Claude Pro\/Max token/);
  assert.ok(!run.output.includes(token), "the token is never echoed");
  const file = path.join(run.piDir, "auth.json");
  if (fs.existsSync(file)) assert.ok(!fs.readFileSync(file, "utf8").includes(token), "nothing stored");
});

/** A command whose run leaves a file behind (`ran()`), as a key stored as a command would be run. */
function probeCommand(t: { after: (fn: () => void) => void }) {
  const dir = tempDir("login-probe");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "ran");
  const script = path.join(dir, "probe.cjs");
  fs.writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, ""); process.stdout.write("probe-ran");\n`);
  return { command: `!node "${script.replaceAll("\\", "/")}"`, ran: () => fs.existsSync(marker) };
}

test("usher login refuses an API key given as a command (a value starting with !), says why, and writes and runs nothing", async (t) => {
  const probe = probeCommand(t);
  const auth = JSON.stringify({ openai: { type: "api_key", key: "fake-openai-key-keep-5c2a" } });
  const run = await usher(t, ["login", "anthropic"], `${probe.command}\n`, undefined, auth);
  assert.equal(run.code, 1, run.output);
  assert.match(run.output, /an API key stored as a command, which Usher does not run/);
  assert.match(run.output, /Store the key itself, or set anthropic's API key environment variable/);
  assert.ok(!run.output.includes(probe.command.slice(1)), "the value is not echoed");
  assert.ok(fs.readFileSync(path.join(run.piDir, "auth.json")).equals(Buffer.from(auth)), "the auth file is read back byte for byte unchanged");
  assert.equal(probe.ran(), false, "the command never ran");
});

test("usher login stores a typed value starting with $! as typed (Pi's escape for a literal !), not as a command", async (t) => {
  const run = await usher(t, ["login", "openai"], "$!fake-key-1234\n");
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(storedAuth(run.piDir).openai, { type: "api_key", key: "$!fake-key-1234" });
  assert.match(run.output, /signed in to openai/);
  assert.ok(!run.output.includes("fake-key-1234"), "the key is never printed");
});

test("usher login leaves an API key stored as a command in place unless --replace is given", async (t) => {
  const probe = probeCommand(t);
  const auth = JSON.stringify({ openai: { type: "api_key", key: probe.command } });
  const kept = await usher(t, ["login", "openai"], `${KEY}\n`, undefined, auth);
  assert.equal(kept.code, 1, kept.output);
  assert.match(kept.output, /an API key stored as a command, which Usher does not run/);
  assert.match(kept.output, /belongs to another tool/);
  assert.match(kept.output, /usher login openai --replace/);
  assert.ok(fs.readFileSync(path.join(kept.piDir, "auth.json")).equals(Buffer.from(auth)), "the auth file is read back byte for byte unchanged");
  assert.ok(!kept.output.includes(KEY), "no credential printed");

  const replaced = await usher(t, ["login", "openai", "--replace"], `${KEY}\n`, undefined, auth);
  assert.equal(replaced.code, 0, replaced.output);
  assert.deepEqual(storedAuth(replaced.piDir).openai, { type: "api_key", key: KEY });
  assert.equal(probe.ran(), false, "the command never ran");
});

test("with a damaged auth file, usher login fails saying so and quotes nothing from the file", async (t) => {
  const fake = "w3Nf8Qd1Xs6Gh0Pk4Ty9Mb2Rv7";
  const run = await usher(t, ["login", "anthropic"], `${KEY}\n`, undefined, `{"anthropic":{"type":"api_key","key":${fake}}}`);
  assert.equal(run.code, 1, run.output);
  assert.match(run.output, /auth file/);
  for (let i = 0; i + 6 <= fake.length; i++) assert.ok(!run.output.includes(fake.slice(i, i + 6)), "no part of the file in the output");
  assert.ok(!run.output.includes(KEY));
});

test("with an auth file that cannot be read, usher login names the file and the error code, and quotes nothing from it", async (t) => {
  const auth = JSON.stringify({ anthropic: { type: "api_key", key: KEY } });
  const run = await usher(t, ["login", "anthropic"], "fake-anthropic-key-5678\n", undefined, auth, {
    env: { USHER_TEST_DENIED: "stat" },
    preload: new URL("./auth-file-denied.ts", import.meta.url).href,
  });
  assert.equal(run.code, 1, run.output);
  assert.ok(run.output.includes(path.join(run.piDir, "auth.json")), `the file is named: ${run.output}`);
  assert.match(run.output, /\bEACCES\b/);
  assert.doesNotMatch(run.output, /failed unexpectedly/);
  assert.ok(!run.output.includes(KEY) && !run.output.includes("fake-anthropic-key-5678"), "no credential printed");
});

test("a refused usher login on a Pi directory with no auth file leaves the directory empty: no auth file, no lock file", async (t) => {
  const probe = probeCommand(t);
  const refusals: Array<[string, string[], string, RegExp]> = [
    ["a key given as a command", ["login", "anthropic"], `${probe.command}\n`, /an API key stored as a command, which Usher does not run/],
    ["a pasted Claude Pro/Max token", ["login", "anthropic"], "sk-ant-oat01-usher-login-fresh-4c1d\n", /Claude Pro\/Max token/],
    ["nothing entered", ["login", "anthropic"], "\n", /Nothing was entered/],
    ["a refused provider", ["login", "github-copilot"], `${KEY}\n`, /does not sign in to github-copilot/],
    ["a provider with no API key sign-in", ["login", "openai-codex"], `${KEY}\n`, /openai-codex has no API key sign-in/],
    ["no such provider", ["login", "no-such-provider"], `${KEY}\n`, /no provider has that name/],
  ];
  for (const [what, args, input, message] of refusals) {
    const run = await usher(t, args, input, undefined, undefined, { emptyPiDir: true });
    assert.equal(run.code, 1, `${what}: ${run.output}`);
    assert.match(run.output, message, what);
    assert.deepEqual(fs.readdirSync(run.piDir), [], `${what}: the directory is left empty`);
  }
  assert.equal(probe.ran(), false, "the command never ran");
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
  // The advice names --replace, which Sign in with ChatGPT needs over a refused sign-in stored for openai.
  assert.match(codex.output, /usher login openai-chatgpt; add --replace when a sign-in Usher does not use is stored for openai\) or an OpenAI API key/);
  for (const [run, provider] of [[copilot, "github-copilot"], [codex, "openai-codex"]] as const) {
    assert.ok(!run.output.includes(KEY));
    // Opening Pi's auth storage may create an empty file; nothing is stored in it.
    const file = path.join(run.piDir, "auth.json");
    assert.equal(fs.existsSync(file) ? storedAuth(run.piDir)[provider] : undefined, undefined, "nothing stored");
    if (fs.existsSync(file)) assert.ok(!fs.readFileSync(file, "utf8").includes(KEY));
  }
});

// `usher login openai-chatgpt` (Sign in with ChatGPT) is tested in bundle.test.ts, for both bin
// entries in one test: Pi binds the fixed port 1455 for it, and test files run in parallel.

test("an unknown command prints the usage and exits 2", async (t) => {
  const run = await usher(t, ["stats"], "");
  assert.equal(run.code, 2);
  assert.match(run.output, /Usage:/);
});
