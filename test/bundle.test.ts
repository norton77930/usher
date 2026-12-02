// The bundled bin entry (bundle/bin.js), run as a real subprocess from a copy of the package
// placed outside the checkout with no node_modules above it, so it can load nothing but the
// bundle. Each answer a client or a user sees is compared with the unbundled bin entry's
// (dist/bin.js) for the same input. Temp directories and fake keys; no network beyond a local
// server on 127.0.0.1 that poses as a model API (Pi's built-in Azure provider, pointed at it by
// Pi's own AZURE_OPENAI_BASE_URL), for the turn with a picture.
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { before, test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import { fakeMcpServer, HALLPASS_INITIALIZE, tempDir } from "./harness.ts"; // importing the harness also drops credential-like variables from this process's env

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const UNBUNDLED = path.join(ROOT, "dist", "bin.js");
const BUNDLE_DIR = path.join(ROOT, "bundle");
const KEY = "sk-ant-api03-usher-bundle-check-5c2e8f1a7d93";
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const USHER_VERSION: string = readJson(path.join(ROOT, "package.json")).version;
const PI_VERSION: string = readJson(path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")).version;
/** How long one request or one command may take, startup included (as in bin-client.ts). */
const BOUND_MS = 90_000;
const PI_DIR = path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
const PI_TUI_DIR = path.join(ROOT, "node_modules", "@earendil-works", "pi-tui");
/** A preload that lists every module the process loads (bundle-loaded-modules.ts). */
const LOADED_CHUNKS = new URL("./bundle-loaded-modules.ts", import.meta.url).href;

/**
 * The files Pi's terminal interface reads by path, as the package holds them: pi-tui's native
 * Windows helper beside the chunks (where pi-tui looks beside its own module), and, under the copy
 * of Pi's package directory the bin entry points Pi at, the theme and HTML export files where Pi
 * looks for them in its package (`dist/...`). Each is Pi's or pi-tui's file, unchanged.
 */
const SHIPPED: { packed: string; from: string }[] = [
  ...["x64", "arm64"].map((arch) => {
    const file = `native/win32/prebuilds/win32-${arch}/win32-platform.node`;
    return { packed: `bundle/${file}`, from: path.join(PI_TUI_DIR, file) };
  }),
  ...[
    "dist/modes/interactive/theme/dark.json",
    "dist/modes/interactive/theme/light.json",
    "dist/core/export-html/template.html",
    "dist/core/export-html/template.css",
    "dist/core/export-html/template.js",
    "dist/core/export-html/vendor/marked.min.js",
    "dist/core/export-html/vendor/marked-cjk-friendly.min.js",
    "dist/core/export-html/vendor/highlight.min.js",
  ].map((file) => ({ packed: `bundle/pi/${file}`, from: path.join(PI_DIR, file) })),
];

/** esbuild's record of the last build, written beside the unbundled output (scripts/bundle.mjs). */
function metafile(): { outputs: Record<string, { inputs: Record<string, unknown> }> } {
  return readJson(path.join(ROOT, "dist", "bundle-metafile.json"));
}

/** The file name of the one chunk in bundle/ that holds an input matching `input`. */
function chunkHolding(input: RegExp): string {
  const chunks = Object.entries(metafile().outputs)
    .filter(([, output]) => Object.keys(output.inputs).some((file) => input.test(file.replace(/\\/g, "/"))))
    .map(([file]) => path.basename(file));
  assert.equal(chunks.length, 1, `one chunk holds ${input}: ${chunks.join(", ")}`);
  return chunks[0]!;
}

/**
 * The chunks that hold terminal code, by esbuild's own record of which inputs each chunk holds:
 * Usher's terminal modules (src/terminal*.ts), Pi's interactive mode and the modules that start
 * Pi's modes (modes/index.js, main.js). Pi's core modules import a few other modules of Pi's
 * modes/interactive/ (its theme and some components, for drawing tool calls) and pi-tui, so those
 * are not the interface's alone and are not counted.
 */
function terminalChunks(): string[] {
  const terminal = /^src\/terminal[^/]*\.ts$|\/pi-coding-agent\/dist\/(main\.js|modes\/index\.js|modes\/interactive\/interactive-mode\.js)$/;
  return Object.entries(metafile().outputs)
    .filter(([file]) => file.endsWith(".js"))
    .filter(([, output]) => Object.keys(output.inputs).some((file) => terminal.test(file.replace(/\\/g, "/"))))
    .map(([file]) => path.basename(file));
}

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

/**
 * A fresh home (HOME, USERPROFILE, Pi agent directory, USHER_HOME) removed after `t`; `extraEnv`
 * is added to the environment.
 */
function home(t: TestContext, auth?: Record<string, unknown> | string, extraEnv: Record<string, string> = {}) {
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
    ...extraEnv,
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
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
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
 * are removed (after-hooks run in the order they were added). `extraEnv` as in `home`.
 */
function acp(t: TestContext, bin: string, extraEnv: Record<string, string> = {}, nodeArgs: string[] = []) {
  let stop: () => Promise<void> = async () => undefined;
  t.after(() => stop());
  const { env } = home(t, undefined, extraEnv);
  const child = spawn(process.execPath, [...nodeArgs, bin], { stdio: ["pipe", "pipe", "pipe"], env });
  child.stdin.on("error", () => undefined);
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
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

test("the bundled usher code without a terminal prints the unbundled one's one line and exits non-zero", async (t) => {
  for (const args of [["code"], ["code", "--continue"]]) {
    const unbundled = await command(t, UNBUNDLED, args);
    const bundled = await command(t, BUNDLED, args);
    assert.notEqual(bundled.code, 0, `${args.join(" ")}: exit code\n${bundled.stderr}`);
    assert.equal(bundled.code, unbundled.code, args.join(" "));
    assert.equal(bundled.stdout, "");
    assert.equal(bundled.stderr, unbundled.stderr, args.join(" "));
    assert.match(bundled.stderr, /^usher: usher code (needs a terminal|takes no arguments)[^\n]*\.\n$/);
  }
});

test("the bundled usher with no arguments loads no chunk that holds terminal code, through initialize and session/new", async (t) => {
  const terminal = terminalChunks();
  assert.ok(terminal.length > 0, "the metafile names the chunks that hold terminal code");
  const list = path.join(tempDir("bundle-loaded"), "loaded-modules.txt");
  const agent = acp(t, BUNDLED, { USHER_TEST_LOADED_MODULES: list }, ["--import", LOADED_CHUNKS]);
  // Removed after the bin has stopped (after-hooks run in the order they were added).
  t.after(() => fs.rmSync(path.dirname(list), { recursive: true, force: true }));
  await agent.call("initialize", HALLPASS_INITIALIZE);
  const cwd = tempDir("bundle-cwd");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const created = await agent.call("session/new", { cwd, mcpServers: [] });
  assert.equal(typeof created.result?.sessionId, "string", JSON.stringify(created));
  const loaded = fs.readFileSync(list, "utf8").split("\n").filter(Boolean);
  const chunks = loaded.filter((url) => url.startsWith("file:")).map((url) => path.basename(fileURLToPath(url)));
  // Proof the list sees the bundle's chunks: the entry and the chunk with Pi's session code.
  assert.ok(chunks.includes("bin.js"), `the preload sees the bundle's chunks: ${chunks.join(", ")}`);
  assert.ok(chunks.includes(chunkHolding(/\/pi-coding-agent\/dist\/core\/agent-session\.js$/)), "the preload sees Pi's session chunk");
  assert.deepEqual(chunks.filter((chunk) => terminal.includes(chunk)), []);
});

test("pi-tui, loaded from the bundle copy outside the checkout, finds and loads its native Windows helper beside its chunk", { skip: process.platform !== "win32" }, async () => {
  // pi-tui's own lookup (native-module-path.js), as the bundled chunk runs it: resolving the package
  // from the chunk (no node_modules above the copy, so it fails), then the paths around the chunk.
  const { getNativeModuleCandidates } = await import(pathToFileURL(path.join(PI_TUI_DIR, "dist", "native-module-path.js")).href);
  const chunk = path.join(path.dirname(BUNDLED), chunkHolding(/\/pi-tui\/dist\/native-module-path\.js$/));
  const fromChunk = createRequire(chunk);
  const nativePath = (arch: string) => path.join("native", "win32", "prebuilds", `win32-${arch}`, "win32-platform.node");
  const candidates: string[] = getNativeModuleCandidates(nativePath(process.arch), {
    moduleUrl: pathToFileURL(chunk).href,
    resolvePackage: (id: string) => fromChunk.resolve(id),
  });
  const found = candidates.find((file) => fs.existsSync(file));
  assert.ok(found, `one of pi-tui's candidates exists: ${candidates.join(", ")}`);
  assert.ok(found.startsWith(path.dirname(BUNDLED) + path.sep), `found in the bundle: ${found}`);
  const helper = fromChunk(found);
  assert.equal(typeof helper.getText, "function", "the helper pi-tui accepts: getText");
  assert.equal(typeof helper.getImage, "function", "the helper pi-tui accepts: getImage");
  // The arm64 helper sits at the same place for its architecture (it cannot load on x64).
  assert.ok(fs.existsSync(path.join(path.dirname(BUNDLED), nativePath("arm64"))), "the arm64 helper is shipped beside the chunks");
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

test("usher login openai-chatgpt starts Sign in with ChatGPT as Usher, from the unbundled and the bundled bin entry", async (t) => {
  // Pi binds the fixed address 127.0.0.1:1455 for the callback, with no other port to fall back
  // to, and prints the sign-in address before any network call; each run is killed there, so no
  // browser is opened and nothing is fetched. Test files run in parallel, so every run that binds
  // that port is in this one test, one after the other: nowhere else in the suite may start it.
  for (const [name, bin] of [["unbundled", UNBUNDLED], ["bundled", BUNDLED]] as const) {
    const { env } = home(t);
    const child = spawn(process.execPath, [bin, "login", "openai-chatgpt"], { stdio: ["pipe", "pipe", "pipe"], env });
    let output = "";
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (d: string) => {
        output += d;
        if (/https:\/\/\S+agent_name_hint=\S+/.test(output)) child.kill();
      });
    }
    child.stdin.on("error", () => undefined);
    const timer = setTimeout(() => child.kill("SIGKILL"), BOUND_MS);
    await exited;
    clearTimeout(timer);
    assert.doesNotMatch(output, /Cannot find module/, `${name}: Pi's flow module loads`);
    assert.match(output, /Open this address in your browser to sign in:/, `${name}: ${output}`);
    const [url = ""] = /https:\/\/\S+/.exec(output) ?? [];
    assert.equal(new URL(url).searchParams.get("agent_name_hint"), "Usher", `${name}: ${url}`);
    assert.match(new URL(url).searchParams.get("ext_agent_host_id") ?? "", /^urn:uuid:[0-9a-f-]{36}$/, `${name}: ${url}`);
  }
});

/**
 * A local stand-in for Bedrock's runtime API on 127.0.0.1: it records each request and refuses it
 * (403, which the AWS SDK does not retry). Closed after `t`.
 */
async function fakeBedrock(t: TestContext) {
  const requests: { url: string; authorization: string | undefined }[] = [];
  const server = http.createServer((req, res) => {
    req.resume().on("end", () => {
      requests.push({ url: req.url ?? "", authorization: req.headers.authorization });
      res.writeHead(403, { "content-type": "application/json", "x-amzn-errortype": "AccessDeniedException" });
      res.end(JSON.stringify({ message: "usher bundle check: refused by the fake server" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, requests };
}

test("a prompt to an Amazon Bedrock model from the bundle reaches the Bedrock API through the AWS SDK", async (t) => {
  const bedrock = await fakeBedrock(t);
  const token = "usher-bundle-dummy-bedrock-token";
  // Pi's Bedrock provider with a bearer token (a dummy); the AWS SDK's own variable points it at
  // the local server (with a region set, Pi leaves the endpoint to the SDK), over HTTP/1.1.
  const agent = acp(t, BUNDLED, {
    AWS_BEARER_TOKEN_BEDROCK: token,
    AWS_REGION: "us-east-1",
    AWS_ENDPOINT_URL_BEDROCK_RUNTIME: bedrock.url,
    AWS_BEDROCK_FORCE_HTTP1: "1",
    // Pi picks a proxy from the model's own address, not the overridden endpoint; a proxy set in
    // the developer's shell would take the request away from the local server.
    NO_PROXY: "*",
  });
  await agent.call("initialize", HALLPASS_INITIALIZE);
  const cwd = tempDir("bundle-cwd");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const created = await agent.call("session/new", { cwd, mcpServers: [] });
  const sessionId = created.result?.sessionId;
  assert.match(created.result?.configOptions?.[0]?.currentValue ?? "", /^amazon-bedrock\//, JSON.stringify(created));

  const prompt = await agent.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hello" }] });
  assert.doesNotMatch(JSON.stringify(prompt) + agent.stderr(), /Cannot find module/);
  assert.ok(bedrock.requests.length > 0, `a request reached the Bedrock API; prompt: ${JSON.stringify(prompt)}`);
  assert.match(bedrock.requests[0]!.url, /^\/model\/.+\/converse-stream$/);
  assert.equal(bedrock.requests[0]!.authorization, `Bearer ${token}`);
});

test("MCP servers started by the bundle do not inherit the PI_PACKAGE_DIR its entry sets, unless their entry sets it", async (t) => {
  const agent = acp(t, BUNDLED);
  await agent.call("initialize", HALLPASS_INITIALIZE);
  const cwd = tempDir("bundle-cwd");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const plain = fakeMcpServer({ name: "plain" });
  const explicit = fakeMcpServer({ name: "explicit" });
  explicit.entry.env.push({ name: "PI_PACKAGE_DIR", value: "set-by-the-client-entry" });
  const created = await agent.call("session/new", { cwd, mcpServers: [plain.entry, explicit.entry] });
  assert.equal(typeof created.result?.sessionId, "string", JSON.stringify(created));
  assert.deepEqual(
    [plain, explicit].map((server) => server.starts().map(({ parentMarker, piPackageDir }) => ({ parentMarker, piPackageDir }))),
    [[{ parentMarker: "inherited", piPackageDir: null }], [{ parentMarker: "inherited", piPackageDir: "set-by-the-client-entry" }]],
  );
});

/** A black `width` x `height` RGB PNG. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (data: Buffer) => {
    let crc = 0xffffffff;
    for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const rows = Buffer.alloc((width * 3 + 1) * height);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** The width and height of a PNG or JPEG. */
function imageSize(image: Buffer): { width: number; height: number } {
  if (image.readUInt32BE(0) === 0x89504e47) return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  assert.equal(image.readUInt16BE(0), 0xffd8, "a PNG or a JPEG");
  for (let at = 2; at < image.length; at += 2 + image.readUInt16BE(at + 2)) {
    const marker = image.readUInt16BE(at);
    if (marker >= 0xffc0 && marker <= 0xffc3) return { width: image.readUInt16BE(at + 7), height: image.readUInt16BE(at + 5) };
  }
  throw new Error("no JPEG frame header");
}

/** Wider than any resize limit Pi applies (2000 px by default), so Pi resizes it with photon. */
const WIDE_PICTURE = { width: 2100, height: 10 };

/**
 * A local stand-in for Azure OpenAI's Responses API on 127.0.0.1: it records each request body and
 * answers with one streamed text reply. Closed after `t`.
 */
async function fakeAzure(t: TestContext) {
  const requests: { url: string; body: any }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (d: string) => (body += d));
    req.on("end", () => {
      requests.push({ url: req.url ?? "", body: JSON.parse(body) });
      const text = "A black strip.";
      const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      const events = [
        { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: text },
        { type: "response.output_item.done", output_index: 0, item: message },
        {
          type: "response.completed",
          response: { id: "resp_1", status: "completed", output: [message], usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } },
        },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, requests };
}

test("a picture in a prompt reaches the model from the bundle, resized by photon, not omitted", async (t) => {
  const model = await fakeAzure(t);
  // Pi's built-in Azure provider with an API key (a dummy), pointed at the local server by Pi's own
  // variable. Usher's model runtime reads no models.json (sign-ins.ts), so a custom provider is not an option.
  const agent = acp(t, BUNDLED, { AZURE_OPENAI_API_KEY: "usher-bundle-dummy-azure-key", AZURE_OPENAI_BASE_URL: model.url });
  await agent.call("initialize", HALLPASS_INITIALIZE);
  const cwd = tempDir("bundle-cwd");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const created = await agent.call("session/new", { cwd, mcpServers: [] });
  const sessionId = created.result?.sessionId;
  assert.match(created.result?.configOptions?.[0]?.currentValue ?? "", /^azure\//, JSON.stringify(created));

  const picture = png(WIDE_PICTURE.width, WIDE_PICTURE.height);
  const prompt = await agent.call("session/prompt", {
    sessionId,
    prompt: [
      { type: "text", text: "What is in this picture?" },
      { type: "image", mimeType: "image/png", data: picture.toString("base64") },
    ],
  });
  assert.equal(prompt.result?.stopReason, "end_turn", JSON.stringify(prompt));

  assert.equal(model.requests.length, 1, "one request to the model");
  const input = model.requests[0]!.body.input as { role: string; content: any }[];
  const user = input.find((item) => item.role === "user");
  assert.ok(user && Array.isArray(user.content), JSON.stringify(input));
  const text = (user.content as any[]).filter((part) => part.type === "input_text").map((part) => part.text).join("\n");
  assert.doesNotMatch(text, /Image omitted/, "the picture was not replaced by a note");
  const images = (user.content as any[]).filter((part) => part.type === "input_image");
  assert.equal(images.length, 1, `one picture sent; text sent: ${text}`);
  const sent = /^data:image\/(?:png|jpeg);base64,(.+)$/.exec(images[0].image_url);
  assert.ok(sent, "the picture is sent inline");
  const size = imageSize(Buffer.from(sent[1]!, "base64"));
  assert.ok(size.width > 0 && size.width < WIDE_PICTURE.width, `resized: ${JSON.stringify(size)}`);
  assert.ok(
    text.includes(`[Image: original ${WIDE_PICTURE.width}x${WIDE_PICTURE.height}, displayed at ${size.width}x${size.height}.`),
    `Pi's resize note: ${text}`,
  );
});

test("the bundle's picture-resize worker resizes a picture with photon, from the copy outside the checkout", async (t) => {
  // Pi's resize module starts the worker beside itself (new URL("./image-resize-worker.js",
  // import.meta.url)), and every chunk of the bundle sits in bundle/.
  const worker = new Worker(path.join(path.dirname(BUNDLED), "image-resize-worker.js"));
  t.after(() => worker.terminate());
  const reply = await new Promise<any>((resolve, reject) => {
    worker.on("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`the worker exited with code ${code}`)));
    worker.postMessage({ inputBytes: new Uint8Array(png(WIDE_PICTURE.width, WIDE_PICTURE.height)), mimeType: "image/png" });
  });
  assert.equal(reply.error, undefined, reply.error);
  assert.ok(reply.result, "photon loaded: a result, not null");
  assert.equal(reply.result.wasResized, true);
  assert.deepEqual([reply.result.originalWidth, reply.result.originalHeight], [WIDE_PICTURE.width, WIDE_PICTURE.height]);
  assert.ok(reply.result.width < WIDE_PICTURE.width, `resized to ${reply.result.width}x${reply.result.height}`);
});

test("the npm package holds the bundle's bin entry, photon's script and wasm unchanged, the resize worker, Pi's package.json copy, the files the terminal interface reads by path and the notices, and no shrinkwrap", () => {
  // --dry-run writes no tarball; --ignore-scripts runs no build.
  const output = execSync("npm pack --dry-run --json --ignore-scripts", { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const [packed] = JSON.parse(output) as { files: { path: string }[] }[];
  const files = new Set(packed!.files.map((file) => file.path.replace(/\\/g, "/")));
  const expected = [
    "bundle/bin.js",
    "bundle/image-resize-worker.js",
    "bundle/photon/package.json",
    "bundle/photon/photon_rs.js",
    "bundle/photon/photon_rs_bg.wasm",
    "bundle/pi/package.json",
    ...SHIPPED.map(({ packed }) => packed),
    "THIRD-PARTY-NOTICES",
  ];
  assert.deepEqual(
    expected.filter((file) => !files.has(file)),
    [],
    "missing from the package",
  );
  // Of Pi's package directory, the package holds its package.json and the files the interface
  // reads, nothing else: not Pi's README, docs, examples or changelog.
  assert.deepEqual(
    [...files].filter((file) => file.startsWith("bundle/pi/")).sort(),
    ["bundle/pi/package.json", ...SHIPPED.map(({ packed }) => packed).filter((file) => file.startsWith("bundle/pi/"))].sort(),
    "Pi's package directory in the package",
  );
  for (const { packed, from } of SHIPPED) {
    assert.ok(fs.readFileSync(path.join(ROOT, packed)).equals(fs.readFileSync(from)), `${packed} is ${path.relative(ROOT, from)}, unchanged`);
  }
  assert.deepEqual(
    [...files].filter((file) => file === "npm-shrinkwrap.json" || file.startsWith("dist/")),
    [],
    "no shrinkwrap and no unbundled output in the package",
  );
  const photon = path.join(ROOT, "node_modules", "@silvia-odwyer", "photon-node");
  for (const file of ["package.json", "photon_rs.js", "photon_rs_bg.wasm"]) {
    const shipped = fs.readFileSync(path.join(BUNDLE_DIR, "photon", file));
    assert.ok(shipped.equals(fs.readFileSync(path.join(photon, file))), `bundle/photon/${file} is photon's, unchanged`);
  }
});

test("THIRD-PARTY-NOTICES names every package esbuild bundled, and photon, each with its version", () => {
  // esbuild's list of the files it bundled, written by the build beside the unbundled output.
  const metafile = readJson(path.join(ROOT, "dist", "bundle-metafile.json")) as { inputs: Record<string, unknown> };
  const expected = new Set<string>();
  for (const input of Object.keys(metafile.inputs)) {
    // Any input with node_modules in its path, also one reached through ../.
    if (!input.replace(/\\/g, "/").split("/").includes("node_modules")) continue;
    // The nearest package.json with a name above the file.
    for (let dir = path.dirname(path.join(ROOT, input)); ; dir = path.dirname(dir)) {
      const file = path.join(dir, "package.json");
      const manifest = fs.existsSync(file) ? readJson(file) : {};
      if (typeof manifest.name === "string") {
        expected.add(`${manifest.name} ${manifest.version}`);
        break;
      }
    }
  }
  const photon = readJson(path.join(ROOT, "node_modules", "@silvia-odwyer", "photon-node", "package.json"));
  expected.add(`${photon.name} ${photon.version}`);
  const names = [...expected].map((id) => id.split(" ")[0]);
  for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-mcp", "@agentclientprotocol/sdk"]) {
    assert.ok(names.includes(name), `${name} is among the ${expected.size} bundled packages`);
  }
  const notices = fs.readFileSync(path.join(ROOT, "THIRD-PARTY-NOTICES"), "utf8");
  const named = new Set(notices.split("\n"));
  assert.deepEqual(
    [...expected].filter((id) => !named.has(id)),
    [],
    "missing from THIRD-PARTY-NOTICES",
  );
  // Licences that sit below a package's root, beside code the bundle holds: undici's fetch code
  // and openai's vendored partial-json-parser (whose licence openai ships under src/ only).
  assert.match(notices, /Copyright \(c\) 2020 Ethan Arrowood/);
  assert.match(notices, /--- src\/_vendor\/partial-json-parser\/LICENSE ---/);
  // The highlight.js that Pi's export template vendors (11.9.0) is not the one esbuild bundled (10.7.3):
  // a section of its own, with the BSD-3-Clause text.
  const parts = notices.split("=".repeat(78));
  const header = parts.findIndex((part) => part.startsWith("\nhighlight.js 11.9.0\n"));
  assert.notEqual(header, -1, "THIRD-PARTY-NOTICES has a highlight.js 11.9.0 section");
  assert.match(parts[header + 1], /vendored in Pi's export template/);
  assert.match(parts[header + 1], /BSD 3-Clause License\n\nCopyright \(c\) 2006, Ivan Sagalaev\./);
});

test("the packed package, installed globally into an empty prefix, holds Usher only, and usher status --json exits 0 from it", async (t) => {
  const work = tempDir("bundle-install");
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const prefix = path.join(work, "prefix");
  fs.mkdirSync(prefix);
  const npm = (args: string) => execSync(`npm ${args}`, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // --ignore-scripts runs no build: the tarball holds what the last build wrote.
  const [packed] = JSON.parse(execSync(`npm pack --json --ignore-scripts --pack-destination "${work}"`, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const tarball = path.join(work, packed.filename);
  // --offline: an install that needed anything beyond the tarball would fail here.
  npm(`install -g --ignore-scripts --offline --no-audit --no-fund --prefix "${prefix}" "${tarball}"`);

  // npm puts global packages in <prefix>/node_modules on Windows and <prefix>/lib/node_modules elsewhere.
  const modules = process.platform === "win32" ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules");
  const installed = fs.readdirSync(modules).flatMap((entry) => (entry.startsWith("@") ? fs.readdirSync(path.join(modules, entry)).map((name) => `${entry}/${name}`) : [entry]));
  assert.deepEqual(installed.filter((name) => name !== ".bin"), ["@norton77930/usher"]);
  assert.ok(!fs.existsSync(path.join(modules, "@norton77930", "usher", "node_modules")), "no package under Usher's node_modules");
  const usher = path.join(modules, "@norton77930", "usher");
  assert.deepEqual(
    SHIPPED.filter(({ packed }) => !fs.existsSync(path.join(usher, packed))).map(({ packed }) => packed),
    [],
    "the files the interface reads by path, installed",
  );
  // Where Pi itself looks for its theme and export files, with its package directory set to the
  // installed copy as the bin entry sets it (src/bundle-bin.ts).
  const { getExportTemplateDir, getThemesDir } = await import(pathToFileURL(path.join(PI_DIR, "dist", "config.js")).href);
  const previous = process.env.PI_PACKAGE_DIR;
  process.env.PI_PACKAGE_DIR = path.join(usher, "bundle", "pi");
  try {
    for (const file of ["dark.json", "light.json"]) assert.ok(fs.existsSync(path.join(getThemesDir(), file)), `Pi finds ${file}`);
    for (const file of ["template.html", "template.css", "template.js", "vendor/marked.min.js", "vendor/marked-cjk-friendly.min.js", "vendor/highlight.min.js"]) {
      assert.ok(fs.existsSync(path.join(getExportTemplateDir(), file)), `Pi finds export-html/${file}`);
    }
  } finally {
    if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
    else process.env.PI_PACKAGE_DIR = previous;
  }

  const bin = process.platform === "win32" ? path.join(prefix, "usher.cmd") : path.join(prefix, "bin", "usher");
  const { env } = home(t);
  const child = spawn(process.platform === "win32" ? `"${bin}"` : bin, ["status", "--json"], { cwd: work, env, shell: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), BOUND_MS);
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  assert.equal(code, 0, stderr);
  assert.ok(Array.isArray(JSON.parse(stdout).providers), stdout);
});
