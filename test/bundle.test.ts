// The bundled bin entry (bundle/bin.js), run as a real subprocess from a copy of the package
// placed outside the checkout with no node_modules above it, so it can load nothing but the
// bundle. Each answer a client or a user sees is compared with the unbundled bin entry's
// (dist/bin.js) for the same input. Paths that need no model only; temp directories and fake
// keys; no network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { HALLPASS_INITIALIZE, tempDir } from "./harness.ts"; // importing the harness also drops credential-like variables from this process's env

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const UNBUNDLED = path.join(ROOT, "dist", "bin.js");
const BUNDLE_DIR = path.join(ROOT, "bundle");
const KEY = "sk-ant-api03-usher-bundle-check-5c2e8f1a7d93";
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const USHER_VERSION: string = readJson(path.join(ROOT, "package.json")).version;
const PI_VERSION: string = readJson(path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")).version;
/** How long one request or one command may take, startup included (as in bin-client.ts). */
const BOUND_MS = 90_000;

/** The bundled bin entry in the package copy outside the checkout (set up in `before`). */
let BUNDLED = "";

before(() => {
  assert.ok(fs.existsSync(path.join(BUNDLE_DIR, "bin.js")), `${BUNDLE_DIR}/bin.js missing: run npm run build`);
  assert.ok(fs.existsSync(UNBUNDLED), `${UNBUNDLED} missing: run npm run build`);
  // What an install holds: Usher's package.json and the bundle, nothing else.
  const pkg = tempDir("bundle-pkg");
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(pkg, "package.json"));
  fs.cpSync(BUNDLE_DIR, path.join(pkg, "bundle"), { recursive: true });
  for (let dir = pkg; ; dir = path.dirname(dir)) {
    assert.ok(!fs.existsSync(path.join(dir, "node_modules")), `${dir} has a node_modules the copy could load from`);
    if (path.dirname(dir) === dir) break;
  }
  BUNDLED = path.join(pkg, "bundle", "bin.js");
  process.on("exit", () => fs.rmSync(pkg, { recursive: true, force: true }));
});

/** A fresh home (HOME, USERPROFILE, Pi agent directory, USHER_HOME) removed after `t`. */
function home(t: TestContext, auth?: Record<string, unknown> | string) {
  const dir = tempDir("bundle-home");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const piDir = path.join(dir, "pi-agent");
  if (auth) {
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(path.join(piDir, "auth.json"), typeof auth === "string" ? auth : JSON.stringify(auth));
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    PI_CODING_AGENT_DIR: piDir,
    USHER_HOME: path.join(dir, "usher"),
    NODE_PATH: undefined,
    PI_PACKAGE_DIR: undefined,
  };
  return { dir, piDir, env };
}

/** Run `bin <args>` once with `input` on stdin, until it exits. */
async function command(t: TestContext, bin: string, args: string[], input = "", auth?: Record<string, unknown> | string) {
  const { piDir, env } = home(t, auth);
  const child = spawn(process.execPath, [bin, ...args], { stdio: ["pipe", "pipe", "pipe"], env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  const timer = setTimeout(() => child.kill("SIGKILL"), BOUND_MS);
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  clearTimeout(timer);
  const authFile = path.join(piDir, "auth.json");
  return { code, stdout, stderr, stored: fs.existsSync(authFile) ? fs.readFileSync(authFile, "utf8") : undefined };
}

interface Reply {
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * `bin` serving ACP over a fresh home. When `t` ends its stdin is closed, so it stops its MCP
 * servers and exits (killed after 15 s), before its home and the directories made after this call
 * are removed (after-hooks run in the order they were added).
 */
function acp(t: TestContext, bin: string) {
  let stop: () => Promise<void> = async () => undefined;
  t.after(() => stop());
  const { env } = home(t);
  const child = spawn(process.execPath, [bin], { stdio: ["pipe", "pipe", "pipe"], env });
  child.stdin.on("error", () => undefined);
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  stop = async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    await exited;
    clearTimeout(timer);
  };
  let stderr = "";
  let buffer = "";
  const pending = new Map<number, (reply: Reply) => void>();
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    buffer += d;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, nl)) as Reply & { id?: number; method?: string };
      buffer = buffer.slice(nl + 1);
      if (typeof msg.id === "number" && !msg.method) pending.get(msg.id)?.(msg);
    }
  });
  let nextId = 1;
  return {
    call(method: string, params: unknown): Promise<Reply> {
      const id = nextId++;
      return new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no reply to ${method} in ${BOUND_MS} ms; stderr:\n${stderr}`)), BOUND_MS);
        void exited.then(() => reject(new Error(`the bin exited before replying to ${method}; stderr:\n${stderr}`)));
        pending.set(id, (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    stderr: () => stderr,
  };
}

/** initialize, session/new and a prompt with no credential, against `bin`. */
async function handshake(t: TestContext, bin: string) {
  const agent = acp(t, bin);
  const initialize = await agent.call("initialize", HALLPASS_INITIALIZE);
  const cwd = tempDir("bundle-cwd");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const created = await agent.call("session/new", { cwd, mcpServers: [] });
  const sessionId = created.result?.sessionId;
  const prompt = await agent.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hello" }] });
  return { initialize, created, sessionId, prompt, stderr: agent.stderr() };
}

test("the bundled bin entry serves ACP: initialize, session/new and a prompt with no usable provider answer as the unbundled one does", async (t) => {
  const unbundled = await handshake(t, UNBUNDLED);
  const bundled = await handshake(t, BUNDLED);
  assert.match(bundled.stderr, /usher: serving ACP on stdio/);

  assert.deepEqual(bundled.initialize, unbundled.initialize);
  assert.deepEqual(bundled.initialize.result.agentInfo, { name: "usher", version: USHER_VERSION });

  assert.equal(typeof bundled.sessionId, "string", JSON.stringify(bundled.created));
  const { sessionId: _a, ...bundledSession } = bundled.created.result;
  const { sessionId: _b, ...unbundledSession } = unbundled.created.result;
  assert.deepEqual(bundledSession, unbundledSession);

  assert.match(unbundled.prompt.error?.message ?? "", /No model is usable/);
  assert.deepEqual(bundled.prompt, unbundled.prompt);
});

test("Pi, loaded from the bundle, reports its own name and version, not Usher's", async (t) => {
  assert.notEqual(PI_VERSION, USHER_VERSION, "the check needs two different versions");
  const agent = acp(t, BUNDLED);
  await agent.call("initialize", HALLPASS_INITIALIZE);
  const cwd = tempDir("bundle-cwd");
  const record = path.join(cwd, "client-info.jsonl");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const server = {
    name: "client-info",
    command: process.execPath,
    args: [fileURLToPath(new URL("./client-info-mcp-server.ts", import.meta.url))],
    env: [{ name: "CLIENT_INFO_RECORD", value: record }],
  };
  const created = await agent.call("session/new", { cwd, mcpServers: [server] });
  assert.equal(typeof created.result?.sessionId, "string", JSON.stringify(created));
  // What Pi's MCP client told the MCP server in `initialize`.
  const [clientInfo] = fs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(clientInfo, { name: "pi", version: PI_VERSION });
});

test("the bundled status --json prints what the unbundled one prints for the same auth file", async (t) => {
  const auth = {
    anthropic: { type: "api_key", key: KEY },
    "openai-codex": { type: "oauth", access: `${KEY}-codex`, refresh: "r", expires: Date.now() + 3600_000 },
  };
  const unbundled = await command(t, UNBUNDLED, ["status", "--json"], "", auth);
  const bundled = await command(t, BUNDLED, ["status", "--json"], "", auth);
  assert.equal(unbundled.code, 0, unbundled.stderr);
  assert.equal(bundled.code, 0, bundled.stderr);
  assert.equal(bundled.stdout, unbundled.stdout);
  assert.deepEqual(
    (JSON.parse(bundled.stdout).providers as { id: string; usable: boolean }[]).filter((p) => p.usable).map((p) => p.id),
    ["anthropic"],
  );
  assert.ok(!(bundled.stdout + bundled.stderr).includes(KEY), "no key text in the output");
});

test("the bundled login refuses what the unbundled one refuses, with the same output, and stores nothing", async (t) => {
  const cases: { name: string; args: string[]; input: string; auth?: string }[] = [
    { name: "a pasted Claude Pro/Max token", args: ["login", "anthropic"], input: "sk-ant-oat01-usher-bundle-paste-9d2a\n" },
    { name: "a key on the command line", args: ["login", "anthropic", KEY], input: "" },
    { name: "GitHub Copilot", args: ["login", "github-copilot"], input: `${KEY}\n` },
    { name: "the Codex CLI sign-in", args: ["login", "openai-codex"], input: `${KEY}\n` },
    { name: "a damaged auth file", args: ["login", "anthropic"], input: `${KEY}\n`, auth: '{"anthropic":{"type":"api_key","key":w3Nf8Qd1}}' },
  ];
  for (const c of cases) {
    const unbundled = await command(t, UNBUNDLED, c.args, c.input, c.auth);
    const bundled = await command(t, BUNDLED, c.args, c.input, c.auth);
    assert.notEqual(unbundled.code, 0, `${c.name}: refused by the unbundled bin entry`);
    assert.equal(bundled.code, unbundled.code, `${c.name}: exit code\n${bundled.stderr}`);
    assert.equal(bundled.stdout, unbundled.stdout, `${c.name}: stdout`);
    assert.equal(bundled.stderr, unbundled.stderr, `${c.name}: stderr`);
    assert.equal(bundled.stored, unbundled.stored, `${c.name}: the auth file afterwards`);
    assert.ok(!(bundled.stdout + bundled.stderr).includes(KEY), `${c.name}: no key printed`);
  }
});
