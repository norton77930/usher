// A fake stdio MCP server for tests: newline-delimited JSON-RPC 2.0, no dependencies.
// It offers a few fake browser tools and records every tool call it runs, so a test can
// tell whether a tool ran.
//
// Environment (passed in the `session/new` entry, merged over the agent's environment):
// - FAKE_MCP_RECORD: file that receives one JSON line per event: `{"event":"start",...}`
//   when the process starts (with the values it sees of USHER_TEST_PARENT_MARKER and PI_PACKAGE_DIR, and the names it has for PATH), `{"event":"call","tool":...,"arguments":...}` per tool call (written
//   when the call starts), `{"event":"cancelled","requestId":...}` per MCP
//   `notifications/cancelled` received, and `{"event":"answered","tool":"hold"}` when a `hold`
//   call has sent its result.
// - The `hold` tool blocks until a file named like FAKE_MCP_RECORD plus `.release` exists, then
//   answers. Like a browser tool waiting for the owner, it keeps blocking after the client
//   cancels the request, and still answers once released (a late result).
// - FAKE_MCP_MODE: `exit` exits with an error before answering anything; `silent` never
//   answers `initialize`; `leak` writes the value of FAKE_MCP_SECRET to stderr, then exits with
//   an error before answering anything; `leak-on-restart` works the first time it starts, and
//   every later start (another `start` already in FAKE_MCP_RECORD) behaves like `leak`. Unset: a
//   working server.
// - FAKE_MCP_STDERR_PAD: in `leak`, this many non-whitespace characters follow the value on the
//   same stderr line, so the value can straddle a cut of the stderr's tail.
// - FAKE_MCP_IGNORE_EOF=1: keep running after the client closes stdin, until killed.
// - FAKE_MCP_INIT_DELAY_MS: answer `initialize` this long after it arrived. The server records
//   `{"event":"initialize"}` when the request arrives and `{"event":"initialized"}` when it answers.
// - FAKE_MCP_RESOURCES=1: also declare the `resources` capability (and answer `resources/list`).
// - FAKE_MCP_READY_PING=1: after answering the first `tools/list`, send the client a `ping` and
//   record `{"event":"ready"}` when its answer arrives. The client reads the server's lines in
//   order, so by then it has also read the `tools/list` answer: the handshake is over on its side.
import fs from "node:fs";
import readline from "node:readline";

const recordFile = process.env.FAKE_MCP_RECORD;
const mode = process.env.FAKE_MCP_MODE;
const initDelayMs = Number(process.env.FAKE_MCP_INIT_DELAY_MS ?? 0);
const withResources = process.env.FAKE_MCP_RESOURCES === "1";
const readyPing = process.env.FAKE_MCP_READY_PING === "1";
const READY_PING_ID = "fake-mcp-ready";
let readyPingSent = false;

function record(entry: Record<string, unknown>): void {
  if (recordFile) fs.appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
}

const restarted = recordFile !== undefined && fs.existsSync(recordFile) && fs.readFileSync(recordFile, "utf8").includes('"event":"start"');
record({
  event: "start",
  pid: process.pid,
  parentMarker: process.env.USHER_TEST_PARENT_MARKER ?? null,
  piPackageDir: process.env.PI_PACKAGE_DIR ?? null,
  pathKeys: Object.keys(process.env).filter((name) => name.toLowerCase() === "path"),
});

if (mode === "exit") {
  process.stderr.write("fake-mcp: cannot reach the browser (scripted startup failure)\n");
  process.exit(3);
}
if (mode === "leak" || (mode === "leak-on-restart" && restarted)) {
  const pad = ".".repeat(Number(process.env.FAKE_MCP_STDERR_PAD ?? 0));
  process.stderr.write(`fake-mcp: login refused for token ${process.env.FAKE_MCP_SECRET ?? ""}${pad}\n`);
  process.exit(3);
}

/** A 1x1 transparent PNG. Same value as FAKE_SCREENSHOT_PNG_BASE64 in harness.ts. */
const SCREENSHOT_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const tools = [
  {
    name: "navigate",
    description: "Open a URL in the current tab.",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  },
  {
    name: "click",
    description: "Click the element matching a CSS selector.",
    inputSchema: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] },
  },
  {
    name: "get_page_text",
    description: "Return the text of the current page.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "screenshot",
    description: "Capture the visible part of the page.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "find_missing",
    description: "Look for an element that never exists. Always fails.",
    inputSchema: { type: "object", properties: { selector: { type: "string" } } },
  },
  {
    name: "wait",
    description: "Wait for a number of milliseconds.",
    inputSchema: { type: "object", properties: { ms: { type: "number" } }, required: ["ms"] },
  },
  {
    name: "hold",
    description: "Block until the test releases the call.",
    inputSchema: { type: "object", properties: {} },
  },
];

/** Resolves once the test has created the release file. */
function released(): Promise<void> {
  const releaseFile = `${recordFile}.release`;
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (fs.existsSync(releaseFile)) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

async function callTool(name: string, args: Record<string, unknown>): Promise<{ content: Content[]; isError?: boolean }> {
  switch (name) {
    case "navigate":
      return { content: [{ type: "text", text: `Navigated to ${String(args.url)}` }] };
    case "click":
      return { content: [{ type: "text", text: `Clicked ${String(args.selector)}` }] };
    case "get_page_text":
      return { content: [{ type: "text", text: "Example Domain. This domain is for use in examples." }] };
    case "screenshot":
      return {
        content: [
          { type: "text", text: "Screenshot of the current tab" },
          { type: "image", data: SCREENSHOT_PNG_BASE64, mimeType: "image/png" },
        ],
      };
    case "find_missing":
      return { content: [{ type: "text", text: `No element matches ${String(args.selector)}` }], isError: true };
    case "wait":
      await new Promise((resolve) => setTimeout(resolve, Number(args.ms)));
      return { content: [{ type: "text", text: `Waited ${String(args.ms)} ms` }] };
    case "hold":
      await released();
      return { content: [{ type: "text", text: "Held call released" }] };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m: { id?: number | string; method?: string; params?: Record<string, any> };
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.method === "initialize") {
    if (mode === "silent") return;
    record({ event: "initialize" });
    const answer = () => {
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: withResources ? { tools: {}, resources: {} } : { tools: {} },
          serverInfo: { name: "fake-browser", version: "0.0.1" },
          instructions: "Fake browser tools for Usher tests.",
        },
      });
      record({ event: "initialized" });
    };
    if (initDelayMs > 0) setTimeout(answer, initDelayMs);
    else answer();
  } else if (m.method === "tools/list") {
    send({ jsonrpc: "2.0", id: m.id, result: { tools } });
    if (readyPing && !readyPingSent) {
      readyPingSent = true;
      send({ jsonrpc: "2.0", id: READY_PING_ID, method: "ping" });
    }
  } else if (m.id === READY_PING_ID && m.method === undefined) {
    record({ event: "ready" });
  } else if (m.method === "resources/list" && withResources) {
    send({ jsonrpc: "2.0", id: m.id, result: { resources: [{ uri: "page://current", name: "Current page" }] } });
  } else if (m.method === "tools/call") {
    const name = String(m.params?.name);
    const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
    record({ event: "call", tool: name, arguments: args });
    callTool(name, args).then(
      (result) => {
        send({ jsonrpc: "2.0", id: m.id, result });
        if (name === "hold") record({ event: "answered", tool: name });
      },
      (error: Error) => send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: error.message } }),
    );
  } else if (m.method === "notifications/cancelled") {
    record({ event: "cancelled", requestId: m.params?.requestId ?? null });
  } else if (m.method === "ping") {
    send({ jsonrpc: "2.0", id: m.id, result: {} });
  } else if (m.id !== undefined && m.method !== undefined) {
    send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});
// Exit when the client closes stdin, like a well-behaved stdio server; a stubborn one stays until killed.
rl.on("close", () => {
  if (process.env.FAKE_MCP_IGNORE_EOF === "1") setInterval(() => undefined, 60_000);
  else process.exit(0);
});
