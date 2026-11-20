// Credentials through the built bin entry, the way Hallpass runs it: a real subprocess with
// Pi's own credential handling (here an environment variable) and nothing offline-unsafe.
// Scans everything the process wrote to stdout and stderr for the secret.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HALLPASS_INITIALIZE, tempDir } from "./harness.ts"; // importing the harness also drops credential-like variables from this process's env

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const SECRET = "sk-ant-usher-leak-check-7d41c9e0b6a2f358";

interface Reply {
  result?: any;
  error?: { code: number; message: string; data?: { message?: string } };
}

/** Run the bin entry with `env` added on top of this process's (already credential-free) env. */
async function withBin(env: Record<string, string>, run: (call: (method: string, params: unknown) => Promise<Reply>) => Promise<void>) {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("cred-home");
  const cwd = tempDir("cred-cwd");
  const child = spawn(process.execPath, [BIN], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, "pi-agent"), USHER_HOME: path.join(home, "usher"), ...env },
  });
  let stdout = "";
  let stderr = "";
  let buffer = "";
  const pending = new Map<number, (reply: Reply) => void>();
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    stdout += d;
    buffer += d;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, nl)) as Reply & { id?: number };
      buffer = buffer.slice(nl + 1);
      if (typeof msg.id === "number") pending.get(msg.id)?.(msg);
    }
  });
  let nextId = 1;
  const call = (method: string, params: unknown) =>
    new Promise<Reply>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  try {
    assert.equal((await call("initialize", HALLPASS_INITIALIZE)).result.protocolVersion, 1);
    await run((method, params) => call(method, { ...(params as object) }));
    return { cwd, stdout, stderr: () => stderr, all: () => stdout + stderr };
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.on("exit", resolve));
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a key in Pi's environment makes that provider's models selectable and appears nowhere in the output", async () => {
  let output = "";
  const cwd = tempDir("cred-cwd-1");
  try {
    await withBin({ ANTHROPIC_API_KEY: SECRET }, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      const option = created.configOptions.find((o: { category: string }) => o.category === "model");
      assert.ok(option, "a model option");
      const anthropic: string[] = option.options.map((o: { value: string }) => o.value).filter((v: string) => v.startsWith("anthropic/"));
      assert.ok(anthropic.length >= 2, `anthropic models offered: ${anthropic.length}`);
      const other = anthropic.find((v) => v !== option.currentValue)!;
      const switched = (await call("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: other })).result;
      assert.equal(switched.configOptions[0].currentValue, other);
      const refused = (await call("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: "openai/gpt-5" })).error;
      assert.equal(refused?.code, -32602);
    }).then((r) => (output = r.all()));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  assert.ok(output.length > 0);
  assert.ok(!output.includes(SECRET), "the key must not appear on stdout or stderr");
});

test("a subscription login stored in Pi's auth.json makes that provider's models selectable and appears nowhere in the output", async () => {
  // A temporary Pi agent directory, never the real ~/.pi: the bin reads <PI_CODING_AGENT_DIR>/auth.json.
  const piDir = tempDir("cred-pi");
  const cwd = tempDir("cred-cwd-3");
  const access = "sk-ant-oat01-usher-login-check-5c2e9a17f04b";
  const refresh = "sk-ant-ort01-usher-login-check-8d61b3e2a9c7";
  fs.writeFileSync(
    path.join(piDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "oauth", access, refresh, expires: Date.now() + 24 * 3600_000 } }),
  );
  let output = "";
  try {
    const run = await withBin({ PI_CODING_AGENT_DIR: piDir }, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      const option = created.configOptions.find((o: { category: string }) => o.category === "model");
      assert.ok(option, "a model option");
      assert.match(option.currentValue, /^anthropic\//);
      const values: string[] = option.options.map((o: { value: string }) => o.value);
      assert.ok(values.length > 0 && values.every((v) => v.startsWith("anthropic/")), `only the logged-in provider: ${values.join(", ")}`);
    });
    output = run.all();
  } finally {
    for (const dir of [piDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(output.length > 0);
  for (const token of [access, refresh]) assert.ok(!output.includes(token), "no token on stdout or stderr");
});

test("with no credential at all, session/new succeeds with no model option and the prompt names the problem", async () => {
  const cwd = tempDir("cred-cwd-2");
  try {
    const run = await withBin({}, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      assert.deepEqual(created.configOptions, []);
      const failed = (await call("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "Hello" }] })).error;
      assert.equal(failed?.code, -32603);
      assert.match(failed!.message, /No model is usable/);
      assert.match(failed!.message, /API key or login/);
      // Names the providers that lack a login, among them the common ones.
      const [, named = ""] = /Providers without an API key or login: (.*)\.$/.exec(failed!.message) ?? [];
      for (const provider of ["anthropic", "openai", "google"]) assert.ok(named.split(", ").includes(provider), `${provider} in: ${named}`);
      assert.equal(failed!.data?.message, failed!.message);
    });
    assert.ok(!run.all().includes(SECRET));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
