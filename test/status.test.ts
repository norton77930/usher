// `usher status --json` through the built bin (Hallpass 042 R-559): one JSON object on stdout
// naming each provider that has models and whether Usher would use a credential for it. Temp Pi
// agent directories and fake keys only; no network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./harness.ts"; // importing the harness also drops credential-like variables from this process's env

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const KEY = "sk-ant-api03-usher-status-check-71c0e4a9d2b6";

interface Status {
  version: number;
  providers: { id: string; usable: boolean }[];
}

/** Run `usher <args>` with Pi's auth file holding `auth` (none: no file), in temp directories; `preload` loaded first. */
async function usher(t: { after: (fn: () => void) => void }, args: string[], auth?: Record<string, unknown>, env: Record<string, string> = {}, preload?: string) {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("status-home");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const piDir = path.join(home, "pi-agent");
  if (auth) {
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify(auth));
  }
  const child = spawn(process.execPath, [...(preload ? ["--import", preload] : []), BIN, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: piDir, USHER_HOME: path.join(home, "usher"), ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, stdout, stderr };
}

const usable = (status: Status) => status.providers.filter((p) => p.usable).map((p) => p.id);

test("status --json names an API-key provider usable, and prints one JSON object with no key in it", async (t) => {
  const run = await usher(t, ["status", "--json"], {
    anthropic: { type: "api_key", key: KEY },
    // A refused sign-in is not usable and its value is not printed either.
    "openai-codex": { type: "oauth", access: `${KEY}-codex`, refresh: "r", expires: Date.now() + 3600_000 },
  });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim().split("\n").length, 1, "one line");
  const status = JSON.parse(run.stdout) as Status;
  assert.deepEqual(Object.keys(status), ["version", "providers"]);
  assert.equal(status.version, 1);
  assert.deepEqual(usable(status), ["anthropic"]);
  for (const provider of status.providers) assert.deepEqual(Object.keys(provider), ["id", "usable"]);
  const ids = status.providers.map((p) => p.id);
  for (const id of ["anthropic", "openai", "google", "openai-codex", "github-copilot"]) assert.ok(ids.includes(id), `${id} listed`);
  assert.ok(!(run.stdout + run.stderr).includes(KEY), "no key text in the output");
});

test("status --json with no credential names no provider usable; an API key in the environment counts", async (t) => {
  const none = await usher(t, ["status", "--json"]);
  assert.equal(none.code, 0, none.stderr);
  assert.deepEqual(usable(JSON.parse(none.stdout)), []);

  const env = await usher(t, ["status", "--json"], undefined, { OPENAI_API_KEY: KEY, COPILOT_GITHUB_TOKEN: KEY });
  assert.equal(env.code, 0, env.stderr);
  assert.deepEqual(usable(JSON.parse(env.stdout)), ["openai"], "GitHub Copilot is never usable");
  assert.ok(!(env.stdout + env.stderr).includes(KEY));
});

test("a Claude Pro/Max token is never usable, from the environment or stored as an API key, and is not printed", async (t) => {
  // Pi sends any key containing sk-ant-oat with Claude Code's identity (Hallpass 042 D-042-6).
  const TOKEN = "sk-ant-oat01-usher-status-check-4f1a9c0e7b";
  const cases: [string, Record<string, unknown> | undefined, Record<string, string>][] = [
    ["ANTHROPIC_OAUTH_TOKEN", undefined, { ANTHROPIC_OAUTH_TOKEN: TOKEN }],
    ["ANTHROPIC_API_KEY", undefined, { ANTHROPIC_API_KEY: TOKEN }],
    ["ANTHROPIC_AUTH_TOKEN", undefined, { ANTHROPIC_AUTH_TOKEN: TOKEN }],
    ["a stored API key", { anthropic: { type: "api_key", key: TOKEN } }, {}],
    ["another provider's variable", undefined, { OPENROUTER_API_KEY: TOKEN }],
  ];
  // Each run starts a bin, which takes seconds (issue #12): the six runs are independent, each in
  // its own temp directories, so they start together rather than one after another.
  const [both, ...runs] = await Promise.all([
    // A refused token is skipped, so a real API key next to it still counts.
    usher(t, ["status", "--json"], undefined, { ANTHROPIC_OAUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: KEY }),
    ...cases.map(([, auth, env]) => usher(t, ["status", "--json"], auth, env)),
  ]);
  for (const [index, [name]] of cases.entries()) {
    const run = runs[index];
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(usable(JSON.parse(run.stdout)), [], name);
    assert.ok(!(run.stdout + run.stderr).includes(TOKEN), `${name}: no token in the output`);
  }
  assert.deepEqual(usable(JSON.parse(both.stdout)), ["anthropic"]);
});

test("status runs no command stored as a key, shows it as not usable, and says why on stderr", async (t) => {
  // Pi resolves a key starting with "!" by running it (up to 10 s each); status reads the file
  // without resolving it. The marker shows whether the command ran; no time bound is asserted,
  // since the bin's own start-up time varies with the machine's load.
  const dir = tempDir("status-cmd");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "ran");
  const script = path.join(dir, "key.js");
  fs.writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); setTimeout(() => console.log("k"), 8000);`);
  const run = await usher(t, ["status", "--json"], { openai: { type: "api_key", key: `!node "${script.replaceAll("\\", "/")}"` } });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(fs.existsSync(marker), false, "the command did not run");
  const status = JSON.parse(run.stdout) as Status;
  assert.deepEqual(usable(status), [], "a key stored as a command is not usable");
  assert.equal(status.providers.find((p) => p.id === "openai")?.usable, false);
  for (const provider of status.providers) assert.deepEqual(Object.keys(provider), ["id", "usable"], "the JSON shape is unchanged");
  assert.match(run.stderr, /Usher does not use the sign-in stored for openai: an API key stored as a command, which Usher does not run\. To replace it, run `usher login openai --replace`\./);
  assert.ok(!run.stderr.includes(script.replaceAll("\\", "/")), "the value is not printed");
});

test("status gives the --replace advice only for a provider `usher login` accepts; a custom provider gets the reason alone", async (t) => {
  const run = await usher(t, ["status", "--json"], {
    openai: { type: "api_key", key: "!echo usher-test-not-run" },
    "usher-custom": { type: "api_key", key: "!echo usher-test-not-run-either" },
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /sign-in stored for openai: an API key stored as a command, which Usher does not run\. To replace it, run `usher login openai --replace`\./);
  assert.match(run.stderr, /sign-in stored for usher-custom: an API key stored as a command, which Usher does not run\.\n/);
  assert.doesNotMatch(run.stderr, /usher login usher-custom/);
  assert.ok(!run.stderr.includes("usher-test-not-run"), "the value is not printed");
});

test("a stored key that Pi's $! escape (or an environment variable) makes a literal starting with ! is usable, not a command", async (t) => {
  const escaped = await usher(t, ["status", "--json"], { openai: { type: "api_key", key: "$!fake-key-1234" } });
  assert.equal(escaped.code, 0, escaped.stderr);
  assert.deepEqual(usable(JSON.parse(escaped.stdout)), ["openai"]);
  assert.equal(escaped.stderr, "", "nothing said about a command");

  const fromEnv = await usher(t, ["status", "--json"], { openai: { type: "api_key", key: "$USHER_STATUS_BANG_KEY" } }, { USHER_STATUS_BANG_KEY: "!fake-key-5678" });
  assert.equal(fromEnv.code, 0, fromEnv.stderr);
  assert.deepEqual(usable(JSON.parse(fromEnv.stdout)), ["openai"]);
  assert.equal(fromEnv.stderr, "", "nothing said about a command");
});

test("status with no auth file creates none", async (t) => {
  const home = tempDir("status-nofile");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const piDir = path.join(home, "pi-agent");
  const run = await usher(t, ["status", "--json"], undefined, { PI_CODING_AGENT_DIR: piDir });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(fs.existsSync(piDir), false, "Pi's agent directory is not created");
});

test("a damaged auth file makes status exit 1 with one line that quotes nothing from the file", async (t) => {
  const home = tempDir("status-damaged");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const piDir = path.join(home, "pi-agent");
  fs.mkdirSync(piDir, { recursive: true });
  const fake = "q7Zx9Kp2Lw4Rt8Vn3Bm6Hy1Jc5";
  // An unquoted value: JSON.parse's message quotes the text around where it stopped.
  fs.writeFileSync(path.join(piDir, "auth.json"), `{"anthropic":{"type":"api_key","key":${fake}}}`);
  const run = await usher(t, ["status", "--json"], undefined, { PI_CODING_AGENT_DIR: piDir });
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr.trim().split("\n").length, 1, run.stderr);
  assert.match(run.stderr, /auth file/);
  for (let i = 0; i + 6 <= fake.length; i++) assert.ok(!run.stderr.includes(fake.slice(i, i + 6)), "no part of the file in the output");
});

test("an auth file that cannot be read makes status exit 1 with the reason, naming the file and the error code, and quoting nothing from it", async (t) => {
  const home = tempDir("status-denied");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const piDir = path.join(home, "pi-agent");
  fs.mkdirSync(piDir, { recursive: true });
  const authFile = path.join(piDir, "auth.json");
  fs.writeFileSync(authFile, JSON.stringify({ anthropic: { type: "api_key", key: KEY } }));
  const run = await usher(t, ["status", "--json"], undefined, { PI_CODING_AGENT_DIR: piDir }, new URL("./auth-file-denied.ts", import.meta.url).href);
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.stdout, "", "no status was printed");
  assert.equal(run.stderr.trim().split("\n").length, 1, run.stderr);
  assert.match(run.stderr, /the status could not be determined/);
  assert.ok(run.stderr.includes(authFile), `the file is named: ${run.stderr}`);
  assert.match(run.stderr, /\bEACCES\b/);
  assert.doesNotMatch(run.stderr, /damaged|usable/);
  assert.ok(!run.stderr.includes(KEY), "nothing from the file");
});

test("status with other arguments prints the usage on stderr and exits 2", async (t) => {
  for (const args of [["status"], ["status", "--json", "--verbose"]]) {
    const run = await usher(t, args);
    assert.equal(run.code, 2, args.join(" "));
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /usher status --json/);
  }
});
