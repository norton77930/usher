// Test harness shared by every Usher test: an ACP client from the same SDK, connected
// in memory to the Usher adapter, with a scripted stand-in model (Pi's faux provider).
// No network, no credential, and every Pi directory points at a fresh temporary folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { serveAcp, type AdapterOptions } from "../src/adapter.ts";
import { browserProfile, type Profile } from "../src/profile.ts";

export { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";

/** What Hallpass 0.26.3 sends in `initialize` (notes/hallpass-acp.md section 1). */
export const HALLPASS_INITIALIZE: acp.InitializeRequest = {
  protocolVersion: acp.PROTOCOL_VERSION,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    elicitation: { form: {} },
  },
  clientInfo: { name: "hallpass", version: "0.0.0" },
};

export function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `usher-test-${prefix}-`));
}

/** The tools `test/fake-mcp-server.ts` offers, as the server names them. */
export const FAKE_MCP_TOOLS = ["navigate", "click", "get_page_text", "screenshot", "find_missing", "wait"];

/** The image the fake `screenshot` tool returns (same value as in fake-mcp-server.ts). */
export const FAKE_SCREENSHOT_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// Set in the test process, so a fake server can show it inherited the agent's environment.
process.env.USHER_TEST_PARENT_MARKER = "inherited";

export interface FakeMcpServer {
  /** The `session/new` entry, in the shape Hallpass sends (stdio, `env` as an array). */
  entry: acp.McpServerStdio;
  /** Tool calls the server ran, in order. */
  calls(): { tool: string; arguments: Record<string, unknown> }[];
  /** Process starts the server recorded, in order. */
  starts(): { pid: number; parentMarker: string | null }[];
}

/**
 * A fake browser MCP server (test/fake-mcp-server.ts). `mode`: `exit` fails before
 * answering anything, `silent` never answers `initialize`.
 */
export function fakeMcpServer(options: { name?: string; mode?: "exit" | "silent" } = {}): FakeMcpServer {
  const recordFile = path.join(tempDir("mcp"), "record.jsonl");
  const env = [{ name: "FAKE_MCP_RECORD", value: recordFile }];
  if (options.mode) env.push({ name: "FAKE_MCP_MODE", value: options.mode });
  const read = (): Record<string, any>[] =>
    fs.existsSync(recordFile)
      ? fs
          .readFileSync(recordFile, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line))
      : [];
  return {
    entry: {
      name: options.name ?? "fake",
      command: process.execPath,
      args: [fileURLToPath(new URL("./fake-mcp-server.ts", import.meta.url))],
      env,
    },
    calls: () => read().filter((e) => e.event === "call").map(({ tool, arguments: args }) => ({ tool, arguments: args })),
    starts: () => read().filter((e) => e.event === "start").map(({ pid, parentMarker }) => ({ pid, parentMarker })),
  };
}

/** Whether a process with this id is still running. */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The names of the tools declared to the model in a request: Pi declares tools through
 * `toolsAdded` / `toolsRemoved` on system messages, so replay them in order.
 */
export function toolsOffered(messages: readonly { role: string }[]): string[] {
  const tools = new Set<string>();
  for (const m of messages) {
    if (m.role !== "system") continue;
    const s = m as { toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] };
    for (const t of s.toolsRemoved ?? []) tools.delete(t.name);
    for (const t of s.toolsAdded ?? []) tools.add(t.name);
  }
  return [...tools].sort();
}

export interface HarnessOptions {
  profile?: Profile;
  /** MCP timeouts passed to the adapter (defaults: the production values). */
  mcp?: AdapterOptions["mcp"];
  /** Register more client-side handlers (for example `session/request_permission`). */
  configureClient?: (app: acp.ClientApp) => acp.ClientApp;
}

export interface Harness {
  /** The connected ACP client: `agent.request(method, params)`, `agent.notify(...)`. */
  agent: acp.ClientContext;
  /** The scripted model. Call `faux.setResponses([...])` before a prompt. */
  faux: FauxProviderHandle;
  /** Every `session/update` notification received, in order. */
  updates: acp.SessionNotification[];
  /** The session working directory passed to `session/new` by `newSession()`. */
  cwd: string;
  /** `initialize` with Hallpass's client capabilities. */
  initialize(): Promise<acp.InitializeResponse>;
  /** `initialize` (if not done yet) then `session/new` with no MCP servers. */
  newSession(params?: Partial<acp.NewSessionRequest>): Promise<acp.NewSessionResponse>;
  /** `session/prompt` with one text block. */
  prompt(sessionId: string, text: string): Promise<acp.PromptResponse>;
  /** Updates of one session, optionally filtered by kind. */
  updatesFor(sessionId: string, kind?: acp.SessionUpdate["sessionUpdate"]): acp.SessionUpdate[];
  close(): Promise<void>;
}

function pipePair() {
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  return {
    agentStream: acp.ndJsonStream(agentToClient.writable, clientToAgent.readable),
    clientStream: acp.ndJsonStream(clientToAgent.writable, agentToClient.readable),
  };
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const agentDir = tempDir("agent");
  const cwd = tempDir("cwd");
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", name: "Faux One", reasoning: true }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);

  const { agentStream, clientStream } = pipePair();
  const agentConnection = serveAcp(agentStream, {
    profile: options.profile ?? browserProfile,
    modelRuntime,
    model: faux.getModel("faux-1"),
    agentDir,
    mcp: options.mcp,
  });

  const updates: acp.SessionNotification[] = [];
  let app = acp.client({ name: "usher-test-client" }).onNotification("session/update", ({ params }) => {
    updates.push(params);
  });
  if (options.configureClient) app = options.configureClient(app);
  const clientConnection = app.connect(clientStream);
  const agent = clientConnection.agent;

  let initialized = false;
  const harness: Harness = {
    agent,
    faux,
    updates,
    cwd,
    async initialize() {
      initialized = true;
      return agent.request("initialize", HALLPASS_INITIALIZE);
    },
    async newSession(params = {}) {
      if (!initialized) await harness.initialize();
      return agent.request("session/new", { cwd, mcpServers: [], ...params });
    },
    prompt(sessionId, text) {
      return agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    },
    updatesFor(sessionId, kind) {
      return updates
        .filter((n) => n.sessionId === sessionId)
        .map((n) => n.update)
        .filter((u) => kind === undefined || u.sessionUpdate === kind);
    },
    async close() {
      clientConnection.close();
      agentConnection.close();
      await agentConnection.stopped;
      for (const dir of [agentDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}
