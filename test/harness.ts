// Test harness shared by every Usher test: an ACP client from the same SDK, connected
// in memory to the Usher adapter, with a scripted stand-in model (Pi's faux provider).
// No network, no credential, and every Pi directory points at a fresh temporary folder.
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider, type FauxProviderHandle, type Provider } from "@earendil-works/pi-ai";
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
export const FAKE_MCP_TOOLS = ["navigate", "click", "get_page_text", "screenshot", "find_missing", "wait", "hold"];

/** The image the fake `screenshot` tool returns (same value as in fake-mcp-server.ts). */
export const FAKE_SCREENSHOT_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// Set in the test process, so a fake server can show it inherited the agent's environment.
process.env.USHER_TEST_PARENT_MARKER = "inherited";

export interface FakeMcpServer {
  /** The `session/new` entry, in the shape Hallpass sends (stdio, `env` as an array). */
  entry: acp.McpServerStdio;
  /** Tool calls the server ran, in order, each recorded as it started. */
  calls(): { tool: string; arguments: Record<string, unknown> }[];
  /** Process starts the server recorded, in order. */
  starts(): { pid: number; parentMarker: string | null; piPackageDir: string | null; pathKeys: string[] }[];
  /** MCP requests the client cancelled (`notifications/cancelled`), in order. */
  cancellations(): { requestId: unknown }[];
  /** How many `hold` calls have sent their result. */
  holdsAnswered(): number;
  /** Let every `hold` call (running or later) answer. */
  releaseHolds(): void;
  /** Whether the server has received MCP `initialize`. */
  initializeReceived(): boolean;
  /** With `readySignal`: whether the client has finished the server's handshake (initialize, tools/list). */
  ready(): boolean;
}

/**
 * A fake browser MCP server (test/fake-mcp-server.ts). `mode`: `exit` fails before
 * answering anything, `silent` never answers `initialize`, `leak` prints `secret` to stderr and
 * fails before answering anything, `leak-on-restart` works when it first starts and acts like
 * `leak` on every later start. `initDelayMs`: the server answers `initialize` that long after
 * it arrived. `resources`: the server also declares the `resources` capability. `ignoreEof`: the
 * server keeps running after its stdin closes, until it is killed. `stderrPad`: in the leak modes,
 * this many non-whitespace characters follow `secret` on its stderr line.
 * `readySignal`: after its handshake the server pings the client, and `ready()` turns true once the
 * client answered, so a test can wait for the client to have finished the handshake.
 */
export function fakeMcpServer(
  options: {
    name?: string;
    mode?: "exit" | "silent" | "leak" | "leak-on-restart";
    secret?: string;
    stderrPad?: number;
    initDelayMs?: number;
    resources?: boolean;
    ignoreEof?: boolean;
    readySignal?: boolean;
  } = {},
): FakeMcpServer {
  const recordFile = path.join(tempDir("mcp"), "record.jsonl");
  const env = [{ name: "FAKE_MCP_RECORD", value: recordFile }];
  if (options.mode) env.push({ name: "FAKE_MCP_MODE", value: options.mode });
  if (options.secret) env.push({ name: "FAKE_MCP_SECRET", value: options.secret });
  if (options.stderrPad) env.push({ name: "FAKE_MCP_STDERR_PAD", value: String(options.stderrPad) });
  if (options.initDelayMs) env.push({ name: "FAKE_MCP_INIT_DELAY_MS", value: String(options.initDelayMs) });
  if (options.resources) env.push({ name: "FAKE_MCP_RESOURCES", value: "1" });
  if (options.ignoreEof) env.push({ name: "FAKE_MCP_IGNORE_EOF", value: "1" });
  if (options.readySignal) env.push({ name: "FAKE_MCP_READY_PING", value: "1" });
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
    starts: () => read().filter((e) => e.event === "start").map(({ pid, parentMarker, piPackageDir, pathKeys }) => ({ pid, parentMarker, piPackageDir, pathKeys })),
    cancellations: () => read().filter((e) => e.event === "cancelled").map(({ requestId }) => ({ requestId })),
    holdsAnswered: () => read().filter((e) => e.event === "answered").length,
    releaseHolds: () => fs.writeFileSync(`${recordFile}.release`, ""),
    initializeReceived: () => read().some((e) => e.event === "initialize"),
    ready: () => read().some((e) => e.event === "ready"),
  };
}

/**
 * An MCP start limit (`mcp.startupTimeoutMs`) for a test that holds it with `holdTimer`: a value
 * no other timer in the process uses. Usher words it as "2 s".
 */
export const HELD_MCP_START_LIMIT_MS = 1_501;

/**
 * Hold the first timer this process sets for exactly `ms`: it fires when the test calls `expire()`,
 * not when `ms` have passed. A limit set to an unusual `ms` (such as Usher's MCP start limit in a
 * test) then expires at a point the test chooses, however fast the machine starts processes.
 * `armed()`: whether that timer has been set. `restore()` puts the real `setTimeout` back.
 */
export function holdTimer(ms: number): { armed(): boolean; expire(): void; restore(): void } {
  const realSetTimeout = globalThis.setTimeout;
  let held: { callback: (...args: any[]) => void; args: any[]; timer: NodeJS.Timeout } | undefined;
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (held !== undefined || delay !== ms) return realSetTimeout(callback, delay, ...args);
    // A real timer that never fires on its own, so the code under test can still clear it.
    const timer = realSetTimeout(() => undefined, 2 ** 31 - 1).unref();
    held = { callback, args, timer };
    return timer;
  }) as typeof setTimeout;
  return {
    armed: () => held !== undefined,
    expire() {
      if (!held) throw new Error(`no timer of ${ms} ms has been set`);
      clearTimeout(held.timer);
      held.callback(...held.args);
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      if (held) clearTimeout(held.timer);
    },
  };
}

/**
 * Wait until `condition` holds (checked every 10 ms). After `ms` it throws naming `what`, so a
 * missing event fails the test instead of hanging the suite.
 */
export async function waitUntil(what: string, condition: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** `promise`, or a rejection naming `what` if it has not settled after `ms`. */
export async function within<T>(what: string, promise: Promise<T>, ms = 10_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const closedByPid = new Map<number, Promise<void>>();
let watchingChildren = false;

/**
 * Start recording every process this test process spawns (the MCP servers Usher starts), so a test
 * can await a killed one's `close` event instead of polling for its pid. Call it once, before the
 * first spawn; the test's own timeout is the only limit on the wait.
 */
export function watchChildren(): void {
  if (watchingChildren) return;
  watchingChildren = true;
  const spawn = childProcess.spawn;
  // cross-spawn (MCP clients) looks `spawn` up on the module at each call, so this sees its children.
  childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    if (child.pid !== undefined) closedByPid.set(child.pid, new Promise<void>((resolve) => child.on("close", () => resolve())));
    return child;
  }) as typeof spawn;
}

/** The 8.3 short form of the existing path `p`, as cmd.exe reports it (the long form where a part has no short name). */
export function shortPath(p: string): string {
  const command = `"for %I in ("${fs.realpathSync.native(p)}") do @echo %~sI"`;
  return childProcess.spawnSync("cmd.exe", ["/d", "/s", "/c", command], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
}

/**
 * A link at `link` to the folder `target`: a symbolic link, or on Windows, where creating one may
 * need a privilege the test lacks, a junction (which Windows follows the same way).
 */
export function linkFolder(target: string, link: string): void {
  try {
    fs.symlinkSync(target, link, "dir");
  } catch (error) {
    if (process.platform !== "win32") throw error;
    fs.symlinkSync(target, link, "junction");
  }
}

/** Resolves when every process of `pids` has closed; `watchChildren()` must have seen it start. */
export async function closed(pids: number[]): Promise<void> {
  await Promise.all(
    pids.map((pid) => {
      const done = closedByPid.get(pid);
      if (!done) throw new Error(`process ${pid} was not spawned under watchChildren()`);
      return done;
    }),
  );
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

// Keep the suite offline and credential-free whatever the developer's shell holds: Pi
// reads provider keys from environment variables, so drop the ones that look like keys.
for (const name of Object.keys(process.env)) {
  if (/(API_KEY|AUTH_TOKEN|_TOKEN|SECRET|^AWS_|^GOOGLE_|^AZURE_)/i.test(name)) delete process.env[name];
}

/**
 * How the test client answers one `session/request_permission`.
 * - `allow` / `reject`: selects the offered option of kind `allow_once` / `reject_once`, picked
 *   by kind as Hallpass does (`cancelled` if no option of that kind is offered).
 * - `cancelled`: outcome `cancelled`.
 * - `{ optionId }`: selects this option id, offered or not.
 * - `{ error }`: answers with this JSON-RPC error.
 * - `{ result }`: answers with this raw value as the result (a malformed answer).
 * - `{ close: true }`: closes the connection instead of answering.
 * - `{ delayMs, answer }`: gives `answer` after `delayMs`.
 * - a function: called with the request; gives the answer it returns (it may first act, for
 *   example send `session/set_mode`).
 */
export type PermissionAnswer =
  | "allow"
  | "reject"
  | "cancelled"
  | { optionId: string }
  | { error: { code: number; message: string } }
  | { result: unknown }
  | { close: true }
  | { delayMs: number; answer: PermissionAnswer }
  | ((request: acp.RequestPermissionRequest) => PermissionAnswer | Promise<PermissionAnswer>);

export interface HarnessOptions {
  /**
   * "default": providers `faux` (faux-1, faux-2) and `faux-b` (b-1) are usable and new sessions
   * start on faux/faux-1 (faux-2 takes text only; the other models also take pictures); provider `vault` (vault-1) is usable only once a key is set for it.
   * "none": only `vault` exists, so no model is usable and new sessions have no model.
   */
  models?: "default" | "none";
  profile?: Profile;
  /** MCP timeouts passed to the adapter (defaults: the production values). */
  mcp?: AdapterOptions["mcp"];
  /** Retry settings passed to the adapter (defaults: the production values). */
  retry?: AdapterOptions["retry"];
  /** Compaction settings passed to the adapter (defaults: the production values). */
  compaction?: AdapterOptions["compaction"];
  /**
   * Streaming speed of the `faux` provider, in tokens (about 4 characters) per second. Unset:
   * a reply streams at once. Set it low to have a long reply still streaming when a test acts.
   */
  tokensPerSecond?: number;
  /**
   * Register more client-side handlers (for example `fs/*`). `session/request_permission` is
   * already handled: script it with `answerPermissions`.
   */
  configureClient?: (app: acp.ClientApp) => acp.ClientApp;
  /**
   * Usher's Pi agent directory (where sessions are stored). Pass the same folder to a second
   * harness to stand in for a restarted Usher. A folder passed here is not removed on close.
   */
  agentDir?: string;
  /** The session working directory. A folder passed here is not removed on close. */
  cwd?: string;
  /**
   * How the adapter creates the model runtime, as the bin does once it serves ACP. Unset: the
   * runtime is there from the start. A test can hold it back (`(runtime) => gate.then(() => runtime)`)
   * or fail it.
   */
  modelRuntime?: (runtime: ModelRuntime) => Promise<ModelRuntime>;
  /** The stored Sign-ins Usher does not use, as the bin reads them (passed to the adapter). Unset: none. */
  refusedSignIns?: AdapterOptions["refusedSignIns"];
}

export interface Harness {
  /** The connected ACP client: `agent.request(method, params)`, `agent.notify(...)`. */
  agent: acp.ClientContext;
  /** The scripted model. Call `faux.setResponses([...])` before a prompt. */
  faux: FauxProviderHandle;
  /** The second scripted provider (`faux-b`), to show a model switch across providers. */
  fauxB: FauxProviderHandle;
  /** The scripted provider that needs a key (`vault`). */
  vault: FauxProviderHandle;
  /** The model runtime the adapter uses: `setRuntimeApiKey("vault", key)` simulates a login. */
  modelRuntime: ModelRuntime;
  /** Everything the agent wrote to the client, as the raw JSON-RPC lines. */
  agentOutput(): string;
  /** Every `session/update` notification received, in order. */
  updates: acp.SessionNotification[];
  /** Every `session/request_permission` request received, in order, recorded on arrival. */
  permissionRequests: acp.RequestPermissionRequest[];
  /**
   * Queue the answers to the next permission requests, one per request in order. With the
   * queue empty a request is answered `allow`.
   */
  answerPermissions(...answers: PermissionAnswer[]): void;
  /**
   * What the client received, in order: `<kind>` for a `session/update`
   * (`tool_call:<toolCallId>:<status>` / `tool_call_update:<toolCallId>:<status>` for tool
   * calls) and `permission:<toolCallId>` for a permission request, recorded on arrival.
   */
  events: string[];
  /** The session working directory passed to `session/new` by `newSession()`. */
  cwd: string;
  /** Usher's Pi agent directory (sessions, `mcp.log`). */
  agentDir: string;
  /** The entries of a session's stored file (`<agentDir>/sessions/<id>.jsonl`), header first. */
  sessionEntries(sessionId: string): Record<string, any>[];
  /** `initialize` with Hallpass's client capabilities. */
  initialize(): Promise<acp.InitializeResponse>;
  /** `initialize` (if not done yet) then `session/new` with no MCP servers. */
  newSession(params?: Partial<acp.NewSessionRequest>): Promise<acp.NewSessionResponse>;
  /** `initialize` (if not done yet) then `session/load` of `sessionId` with no MCP servers. */
  loadSession(sessionId: string, params?: Partial<acp.LoadSessionRequest>): Promise<acp.LoadSessionResponse>;
  /** `session/prompt` with one text block. */
  prompt(sessionId: string, text: string): Promise<acp.PromptResponse>;
  /** The `session/cancel` notification. */
  cancel(sessionId: string): Promise<void>;
  /** Updates of one session, optionally filtered by kind. */
  updatesFor(sessionId: string, kind?: acp.SessionUpdate["sessionUpdate"]): acp.SessionUpdate[];
  /**
   * Close the client's end of the connection and end the agent's input at once, as a client
   * that closes the bin's stdin and goes away does.
   */
  closeClient(): void;
  /** The adapter's `stopped`: settles after the connection closed and every session stopped. */
  stopped: Promise<void>;
  close(): Promise<void>;
}

function pipePair(onAgentOutput: (chunk: Uint8Array) => void) {
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      onAgentOutput(chunk);
      controller.enqueue(chunk);
    },
  });
  let toAgent!: TransformStreamDefaultController<Uint8Array>;
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      toAgent = controller;
    },
  });
  return {
    agentStream: acp.ndJsonStream(agentToClient.writable, clientToAgent.readable),
    clientStream: acp.ndJsonStream(clientToAgent.writable, agentToClient.readable),
    /** End the agent's input, as the end of stdin does for the bin. */
    endAgentInput: () => toAgent.terminate(),
  };
}

/** A scripted provider that is usable only once a key is stored or set for it. */
function vaultProvider(): FauxProviderHandle {
  const handle = fauxProvider({ provider: "vault", models: [{ id: "vault-1", name: "Vault One" }] });
  const provider: Provider = {
    ...handle.provider,
    auth: { apiKey: { name: "Vault", resolve: async ({ credential }) => (credential?.key ? { auth: {} } : undefined) } },
  };
  return { ...handle, provider };
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const agentDir = options.agentDir ?? tempDir("agent");
  const cwd = options.cwd ?? tempDir("cwd");
  const ownDirs = [options.agentDir ? undefined : agentDir, options.cwd ? undefined : cwd].filter((d) => d !== undefined);
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-1", name: "Faux One", reasoning: true }, { id: "faux-2", name: "Faux Two", input: ["text"] }],
    tokensPerSecond: options.tokensPerSecond,
  });
  const fauxB = fauxProvider({ provider: "faux-b", models: [{ id: "b-1", name: "Faux B One" }] });
  const vault = vaultProvider();
  const noModels = options.models === "none";
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  if (!noModels) {
    modelRuntime.registerNativeProvider(faux.provider);
    modelRuntime.registerNativeProvider(fauxB.provider);
  }
  modelRuntime.registerNativeProvider(vault.provider);

  const outputChunks: string[] = [];
  const decoder = new TextDecoder();
  const { agentStream, clientStream, endAgentInput } = pipePair((chunk) => outputChunks.push(decoder.decode(chunk, { stream: true })));
  const agentConnection = serveAcp(agentStream, {
    profile: options.profile ?? browserProfile,
    modelRuntime: options.modelRuntime ? () => options.modelRuntime!(modelRuntime) : modelRuntime,
    model: noModels ? undefined : faux.getModel("faux-1"),
    agentDir,
    mcp: options.mcp,
    retry: options.retry,
    compaction: options.compaction,
    refusedSignIns: options.refusedSignIns,
  });

  const updates: acp.SessionNotification[] = [];
  const events: string[] = [];
  const permissionRequests: acp.RequestPermissionRequest[] = [];
  const permissionAnswers: PermissionAnswer[] = [];
  let app = acp
    .client({ name: "usher-test-client" })
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
      const u = params.update;
      events.push(
        u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update"
          ? `${u.sessionUpdate}:${u.toolCallId}:${u.status ?? ""}`
          : u.sessionUpdate,
      );
    })
    .onRequest("session/request_permission", async ({ params }) => {
      permissionRequests.push(params);
      events.push(`permission:${params.toolCall.toolCallId}`);
      return answerPermission(params, permissionAnswers.shift() ?? "allow");
    });
  if (options.configureClient) app = options.configureClient(app);
  const clientConnection = app.connect(clientStream);

  async function answerPermission(request: acp.RequestPermissionRequest, answer: PermissionAnswer): Promise<any> {
    if (typeof answer === "function") return answerPermission(request, await answer(request));
    if (answer === "cancelled") return { outcome: { outcome: "cancelled" } };
    if (answer === "allow" || answer === "reject") {
      const option = request.options.find((o) => o.kind === (answer === "allow" ? "allow_once" : "reject_once"));
      return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
    }
    if ("optionId" in answer) return { outcome: { outcome: "selected", optionId: answer.optionId } };
    if ("error" in answer) throw new acp.RequestError(answer.error.code, answer.error.message);
    if ("result" in answer) return answer.result;
    if ("close" in answer) {
      clientConnection.close();
      return new Promise(() => undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
    return answerPermission(request, answer.answer);
  }
  const agent = clientConnection.agent;

  let initialized = false;
  const harness: Harness = {
    agent,
    faux,
    fauxB,
    vault,
    modelRuntime,
    agentOutput: () => outputChunks.join(""),
    updates,
    permissionRequests,
    answerPermissions: (...answers) => {
      permissionAnswers.push(...answers);
    },
    events,
    cwd,
    agentDir,
    sessionEntries(sessionId) {
      const file = path.join(agentDir, "sessions", `${sessionId}.jsonl`);
      if (!fs.existsSync(file)) return [];
      return fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line));
    },
    async initialize() {
      initialized = true;
      return agent.request("initialize", HALLPASS_INITIALIZE);
    },
    async newSession(params = {}) {
      if (!initialized) await harness.initialize();
      return agent.request("session/new", { cwd, mcpServers: [], ...params });
    },
    async loadSession(sessionId, params = {}) {
      if (!initialized) await harness.initialize();
      return agent.request("session/load", { sessionId, cwd, mcpServers: [], ...params });
    },
    prompt(sessionId, text) {
      return agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    },
    cancel(sessionId) {
      return agent.notify("session/cancel", { sessionId });
    },
    updatesFor(sessionId, kind) {
      return updates
        .filter((n) => n.sessionId === sessionId)
        .map((n) => n.update)
        .filter((u) => kind === undefined || u.sessionUpdate === kind);
    },
    closeClient() {
      clientConnection.close();
      endAgentInput();
    },
    stopped: agentConnection.stopped,
    async close() {
      clientConnection.close();
      agentConnection.close();
      await agentConnection.stopped;
      for (const dir of ownDirs) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}
