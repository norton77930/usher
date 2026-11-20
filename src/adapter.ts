// ACP adapter: serves the Agent Client Protocol on a stream and runs each ACP session as
// a Pi session built from a profile. It knows nothing about browsers.
//
// Where later work plugs in:
// - createPiSession(): how a Pi session is built (extensions such as the permission hook).
//   startSession() runs it for both `session/new` and `session/load`. The session's MCP
//   servers come from mcp-servers.ts; its storage from newSessionStore() / openSessionStore().
// - toSessionUpdate(): how Pi session events become ACP `session/update` notifications.
// - AdapterOptions.modelRuntime / model: which models a session can use. model-options.ts
//   turns them into the ACP model option and the missing-credential error.
// - serveAcp(): the table of ACP methods. Unregistered methods answer "method not found".
import fs from "node:fs";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionFactory,
  type ModelRuntime,
  type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { credentialProblem, MODEL_CONFIG_ID, offerModels, type ModelOffer } from "./model-options.ts";
import type { Profile } from "./profile.ts";
import { MCP_CALL_TIMEOUT_SECONDS, MCP_STARTUP_TIMEOUT_MS, McpServerStartError, sessionMcpServers } from "./mcp-servers.ts";

export interface AdapterOptions {
  /** The agent flavour every session is built from. */
  profile: Profile;
  /**
   * The model runtime sessions use. Injected so that production wiring (the bin entry,
   * Pi's own credentials) and tests (a scripted model) differ only here.
   */
  modelRuntime: ModelRuntime;
  /** Model for new sessions. Unset: Pi picks a default among models with a credential. */
  model?: Model<Api>;
  /** Usher-owned Pi agent directory. Never the user's `~/.pi/agent`. */
  agentDir: string;
  /** MCP timeouts. Defaults: 600 s per call, 30 s for a server to start and list its tools. */
  mcp?: { callTimeoutSeconds?: number; startupTimeoutMs?: number };
}

/** One ACP session and the Pi session behind it. */
interface UsherSession {
  id: string;
  pi: AgentSession;
  modeId: string;
  /** Where Pi extensions of this session send updates during a prompt. */
  updates: UpdateSink;
  /** The model offer the client last saw: sent in a response or in `config_option_update`. */
  offer: ModelOffer;
  /** The running `session/prompt` turn. `session/cancel` aborts it; unset between turns. */
  turn?: AbortController;
}

/** Pi 1.5.2's built-in tools. The ones a profile does not keep are removed from the registry. */
const PI_BUILTIN_TOOLS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];

const USHER_VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/**
 * Build a Pi session for `profile` that loads nothing implicitly from disk: no extensions,
 * skills, prompt templates, themes, context files, settings or system prompt files.
 */
async function createPiSession(
  options: AdapterOptions,
  cwd: string,
  extensionFactories: ExtensionFactory[],
  store: { sessionManager: SessionManager; model: Model<Api> | undefined },
): Promise<AgentSession> {
  const { profile } = options;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: profile.systemPrompt,
    appendSystemPrompt: [],
    systemPromptOverride: () => profile.systemPrompt,
    appendSystemPromptOverride: () => [],
    extensionFactories,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: options.agentDir,
    modelRuntime: options.modelRuntime,
    model: store.model,
    resourceLoader,
    settingsManager,
    sessionManager: store.sessionManager,
    noTools: profile.builtinTools.length === 0 ? "builtin" : undefined,
    excludeTools: PI_BUILTIN_TOOLS.filter((name) => !profile.builtinTools.includes(name)),
  });
  // Starts the extensions (session_start), which connects the MCP servers.
  await session.bindExtensions({});
  return session;
}

/** Stop a Pi session: abort its run, let extensions shut down (MCP servers stop), dispose it. */
async function closePiSession(pi: AgentSession): Promise<void> {
  try {
    await pi.abort();
    await pi.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    pi.dispose();
  }
}

// Session storage: one Pi session file per session, `<agentDir>/sessions/<session id>.jsonl`,
// whatever the session's cwd. Pi appends every entry (each user message, assistant message
// and tool result) to the file synchronously as it is produced.

/** The ids Usher hands out (Pi's UUIDv7, lowercase). Any other id names no session file. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function sessionNotFound(sessionId: string): acp.RequestError {
  return new acp.RequestError(-32002, `Session not found: ${sessionId}`);
}

function sessionsDir(options: AdapterOptions): string {
  return path.join(options.agentDir, "sessions");
}

/**
 * A new persistent session. Pi writes a session file only once it holds a message, so the
 * header is written here: a session that was opened but never prompted can still be loaded.
 */
function newSessionStore(options: AdapterOptions, cwd: string): SessionManager {
  const dir = sessionsDir(options);
  fs.mkdirSync(dir, { recursive: true });
  const header = SessionManager.inMemory(cwd).getHeader();
  if (!header) throw internalError("Pi created a session without a header.");
  const file = path.join(dir, `${header.id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify(header)}\n`, { flag: "wx" });
  return SessionManager.open(file, dir, cwd);
}

/**
 * Reopen the stored session `sessionId`, running in `cwd`. The id is checked before the file
 * system is touched, and the file is checked whole before Pi reads it: Pi silently starts a
 * new session over an empty file and skips lines it cannot parse.
 */
function openSessionStore(options: AdapterOptions, sessionId: string, cwd: string): SessionManager {
  if (!SESSION_ID.test(sessionId)) throw sessionNotFound(sessionId);
  const dir = sessionsDir(options);
  const file = path.join(dir, `${sessionId}.jsonl`);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw sessionNotFound(sessionId);
    throw internalError(`Session ${sessionId} cannot be read: ${(error as Error).message}`);
  }
  const problem = sessionFileProblem(text, sessionId);
  if (problem) throw internalError(`Session ${sessionId} cannot be loaded: its file is damaged (${problem}).`);
  return SessionManager.open(file, dir, cwd);
}

/** Why `text` is not a complete Pi session file for `sessionId`, or undefined when it is. */
function sessionFileProblem(text: string, sessionId: string): string | undefined {
  if (text.length === 0) return "it is empty";
  if (!text.endsWith("\n")) return "its last entry is cut off";
  const lines = text.slice(0, -1).split("\n");
  for (const [index, line] of lines.entries()) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return `line ${index + 1} is not a JSON entry`;
    }
    const { type, id } = (entry ?? {}) as { type?: unknown; id?: unknown };
    if (index === 0 && (type !== "session" || id !== sessionId)) return "it does not start with this session's header";
    if (typeof type !== "string" || typeof id !== "string") return `line ${index + 1} is not a session entry`;
  }
  return undefined;
}

/** The model the stored session last used, if it is still usable. */
async function lastUsedModel(options: AdapterOptions, store: SessionManager): Promise<Model<Api> | undefined> {
  const last = store
    .getBranch()
    .filter((entry) => entry.type === "model_change")
    .at(-1);
  if (!last) return undefined;
  const available = await options.modelRuntime.getAvailable();
  return available.find((model) => model.provider === last.provider && model.id === last.modelId);
}

/** The user and assistant text of a session's history, as ACP replay updates in order. */
function replayUpdates(pi: AgentSession): acp.SessionUpdate[] {
  const texts = (content: unknown): string[] =>
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content.filter((block) => block?.type === "text").map((block) => block.text as string)
        : [];
  return pi.messages.flatMap((message): acp.SessionUpdate[] => {
    if (message.role !== "user" && message.role !== "assistant") return [];
    const sessionUpdate = message.role === "user" ? "user_message_chunk" : "agent_message_chunk";
    return texts(message.content)
      .filter((text) => text.length > 0)
      .map((text) => ({ sessionUpdate, content: { type: "text", text } }));
  });
}

/** Connects the Pi extensions of a session to its running prompt, if one is running. */
interface UpdateSink {
  send?: (update: acp.SessionUpdate) => void;
  /** Decides whether a tool call of the running prompt may run. Unset: no tool call runs. */
  decide?: (toolCallId: string) => Promise<ToolDecision>;
}

/**
 * What became of a tool call's permission. Only `run` lets the call run. `refused`: the user
 * rejected it. `cancelled`: the user cancelled the prompt; the turn ends. `unanswered`: no
 * usable answer (the request failed, the connection closed, an unknown option was selected).
 */
type ToolDecision = "run" | "refused" | "cancelled" | "unanswered";

/** The two options of a permission prompt. Hallpass picks by kind; the ids are Usher's own. */
const ALLOW_OPTION: acp.PermissionOption = { optionId: "allow", name: "Allow", kind: "allow_once" };
const REJECT_OPTION: acp.PermissionOption = { optionId: "reject", name: "Reject", kind: "reject_once" };

/** The tool result the model receives for a call that did not run. */
const NOT_RUN_REASON: Record<Exclude<ToolDecision, "run">, string> = {
  refused: "The user refused this tool call, so it did not run.",
  cancelled: "The user cancelled the turn, so this tool call did not run.",
  unanswered: "Permission for this tool call could not be obtained, so it did not run.",
};

/**
 * The permission gate: every tool call waits here for the running prompt's decision and runs
 * only on `run`. Any other decision, no running prompt, or an error blocks the call; Pi then
 * reports it failed with the reason as its result. `cancelled` also aborts the run, which ends
 * the turn. Belongs before toolProgressExtension, so a blocked call is never reported running.
 */
function permissionExtension(sink: UpdateSink): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
      let decision: ToolDecision = "unanswered";
      try {
        if (sink.decide) decision = await sink.decide(event.toolCallId);
      } catch {
        decision = "unanswered";
      }
      if (decision === "run") return undefined;
      if (decision === "cancelled") {
        try {
          ctx.abort();
        } catch {
          // The call is blocked below whether or not the abort took.
        }
      }
      return { block: true, reason: NOT_RUN_REASON[decision] ?? NOT_RUN_REASON.unanswered };
    });
  };
}

/**
 * Reports a tool call as `in_progress` when it is about to run. Pi announces the call
 * (`tool_execution_start`, sent as a pending `tool_call`) before its `tool_call` hooks run;
 * this hook belongs last in the extension list, so any earlier hook that blocks the call
 * (a permission prompt) keeps it from being reported as running.
 */
function toolProgressExtension(sink: UpdateSink): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", (event) => {
      sink.send?.({ sessionUpdate: "tool_call_update", toolCallId: event.toolCallId, status: "in_progress" });
      return undefined;
    });
  };
}

/** ACP title of a tool: `<server> - <tool> (MCP)` for MCP tools, else the tool's name. */
function toolTitle(pi: AgentSession, toolName: string): string {
  const namespace = pi.getAllTools().find((tool) => tool.name === toolName)?.namespace;
  const server = namespace?.aliases?.[0];
  if (namespace && server && toolName.startsWith(`${namespace.name}__`)) {
    return `${server} - ${toolName.slice(namespace.name.length + 2)} (MCP)`;
  }
  return toolName;
}

/** A Pi tool result's text and image blocks as ACP tool call content. */
function toolCallContent(content: unknown): acp.ToolCallContent[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): acp.ToolCallContent[] => {
    if (block?.type === "text") return [{ type: "content", content: { type: "text", text: block.text } }];
    if (block?.type === "image") {
      return [{ type: "content", content: { type: "image", data: block.data, mimeType: block.mimeType } }];
    }
    return [];
  });
}

/**
 * Map one Pi session event to the ACP update it produces, if any. Events Pi emits for the
 * system and user messages, turn boundaries and settling produce nothing. `titleOf` names a
 * tool for a `tool_call` announcement.
 */
export function toSessionUpdate(
  event: AgentSessionEvent,
  titleOf: (toolName: string) => string = (name) => name,
): acp.SessionUpdate | undefined {
  if (event.type === "tool_execution_start") {
    return {
      sessionUpdate: "tool_call",
      toolCallId: event.toolCallId,
      title: titleOf(event.toolName),
      kind: "other",
      status: "pending",
      rawInput: event.args,
    };
  }
  if (event.type === "tool_execution_end") {
    return {
      sessionUpdate: "tool_call_update",
      toolCallId: event.toolCallId,
      status: event.isError ? "failed" : "completed",
      content: toolCallContent(event.result?.content),
    };
  }
  if (event.type === "message_update") {
    const e = event.assistantMessageEvent;
    if (e.type === "text_delta") {
      return { sessionUpdate: "agent_message_chunk", content: { type: "text", text: e.delta } };
    }
    if (e.type === "thinking_delta") {
      return { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: e.delta } };
    }
  }
  return undefined;
}

/** ACP prompt content as the text Pi receives. P0 advertises no image, audio or embedded context. */
function promptText(prompt: acp.ContentBlock[]): string {
  return prompt
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "resource_link") return block.uri;
      return "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * `promise`'s value, or `undefined` as soon as `signal` aborts. The promise is left to settle on
 * its own; once aborted, its value or error is ignored.
 */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** A JSON-RPC internal error whose human-readable reason is also in `data.message`. */
function internalError(message: string): acp.RequestError {
  return new acp.RequestError(-32603, message, { message });
}

/** A model error's text sent to the client, at most (longer text is cut, with a trailing "…"). */
const MODEL_ERROR_CHARS = 500;

/**
 * Patterns of credential values in a provider's error text (often a raw HTTP body). Usher holds
 * no credential values itself (Pi's model runtime does), so it cannot replace known values; this
 * is a mitigation for common shapes, not a guarantee.
 */
const CREDENTIAL_PATTERNS: [RegExp, string][] = [
  // Authorization: Bearer <token>
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  // JSON fields and headers named like a credential: "api_key": "...", x-api-key: ...
  [
    /((?:api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|token)["']?\s*[:=]\s*["']?)[^"'\s,;}]{8,}/gi,
    "$1[redacted]",
  ],
  // Common key prefixes: OpenAI / Anthropic (sk-), xAI, Groq, Google, AWS, GitHub, GitLab, Hugging Face, Perplexity, Slack.
  [
    /\b(?:sk-|sk_|rk_|xai-|gsk_|AIza|AKIA|ASIA|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|hf_|pplx-|xox[abprs]-)[A-Za-z0-9_-]{8,}/g,
    "[redacted]",
  ],
];

/** A model error's text as the client may see it: credential-shaped values replaced, then capped. */
function clientSafeModelError(text: string): string {
  const redacted = CREDENTIAL_PATTERNS.reduce((t, [pattern, replacement]) => t.replace(pattern, replacement), text);
  return redacted.length > MODEL_ERROR_CHARS ? `${redacted.slice(0, MODEL_ERROR_CHARS)}…` : redacted;
}

/** The ACP stop reason of a finished Pi run, or a JSON-RPC error for a failed one. */
function stopReasonOf(pi: AgentSession): acp.StopReason {
  const last = [...pi.messages].reverse().find((m) => m.role === "assistant");
  if (!last || last.role !== "assistant") throw internalError("The model returned no reply.");
  switch (last.stopReason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "aborted":
      return "cancelled";
    case "error":
      throw internalError(last.errorMessage ? clientSafeModelError(last.errorMessage) : "The model request failed.");
    default:
      throw internalError(`Unexpected model stop reason: ${last.stopReason}`);
  }
}

/** The ACP connection, plus `stopped`: settles after it closed and every session (and its MCP servers) stopped. */
export type UsherConnection = acp.AgentConnection & { stopped: Promise<void> };

/** Serve ACP on `stream` until the connection closes. */
export function serveAcp(stream: acp.Stream, options: AdapterOptions): UsherConnection {
  const { profile } = options;
  const sessions = new Map<string, UsherSession>();

  const app = acp
    .agent({ name: "usher" })
    .onRequest("initialize", async () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
      },
      agentInfo: { name: "usher", version: USHER_VERSION },
      authMethods: [],
    }))
    .onRequest("session/new", async ({ params }) => {
      const store = newSessionStore(options, params.cwd);
      let session: UsherSession;
      try {
        session = await startSession(params.cwd, params.mcpServers, store, options.model);
      } catch (error) {
        // The client never learns this id: leave no session file behind.
        fs.rmSync(store.getSessionFile()!, { force: true });
        throw error;
      }
      return {
        sessionId: session.id,
        modes: { currentModeId: session.modeId, availableModes: profile.modes.availableModes },
        configOptions: session.offer.configOptions,
      };
    })
    .onRequest("session/load", async ({ params, client }) => {
      const session = await oneLoadAtATime(params.sessionId, async () => {
        // Already open here: replace it, so that one live Pi session writes the file.
        const open = sessions.get(params.sessionId);
        if (open) {
          sessions.delete(open.id);
          await stopSession(open);
        }
        const store = openSessionStore(options, params.sessionId, params.cwd);
        const model = (await lastUsedModel(options, store)) ?? options.model;
        return startSession(params.cwd, params.mcpServers, store, model);
      });
      for (const update of replayUpdates(session.pi)) {
        await client.notify("session/update", { sessionId: session.id, update });
      }
      return {
        modes: { currentModeId: session.modeId, availableModes: profile.modes.availableModes },
        configOptions: session.offer.configOptions,
      };
    })
    .onRequest("session/set_mode", async ({ params, client }) => {
      const session = getSession(params.sessionId);
      if (!profile.modes.availableModes.some((mode) => mode.id === params.modeId)) {
        throw acp.RequestError.invalidParams({ modeId: params.modeId }, `Unknown mode: ${params.modeId}`);
      }
      // Read by the permission hook when each tool call is about to run.
      session.modeId = params.modeId;
      await client.notify("session/update", {
        sessionId: session.id,
        update: { sessionUpdate: "current_mode_update", currentModeId: session.modeId },
      });
      return {};
    })
    .onRequest("session/set_config_option", async ({ params }) => {
      const session = getSession(params.sessionId);
      const model = params.configId === MODEL_CONFIG_ID && typeof params.value === "string" ? session.offer.models.get(params.value) : undefined;
      if (!model) throw acp.RequestError.invalidParams({ configId: params.configId, value: params.value }, "Unknown option or value");
      await session.pi.setModel(model);
      session.offer = await offerModels(options.modelRuntime, session.pi.model);
      return { configOptions: session.offer.configOptions };
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const session = getSession(params.sessionId);
      // One turn per session; a second prompt must not take over the running turn's cancel.
      if (session.turn) throw internalError("This session is already running a prompt turn.");
      const turn = new AbortController();
      session.turn = turn;
      try {
        return await runTurn(session, turn.signal, params.prompt, client);
      } finally {
        if (session.turn === turn) session.turn = undefined;
      }
    })
    .onNotification("session/cancel", ({ params }) => {
      // A notification: nothing goes back to the client, whether or not a turn was running.
      sessions.get(params.sessionId)?.turn?.abort();
    });

  /**
   * Run one prompt turn and give its stop reason. Once `cancelled` aborts, the turn ends as
   * `cancelled` whatever the Pi run ends with.
   */
  async function runTurn(
    session: UsherSession,
    cancelled: AbortSignal,
    prompt: acp.ContentBlock[],
    client: acp.AgentContext,
  ): Promise<acp.PromptResponse> {
    await announceModelChanges(session, client);
    const problem = await credentialProblem(options.modelRuntime, session.pi.model);
    if (problem) throw internalError(problem);
    // Cancelled before the Pi run started: the model is never asked.
    if (cancelled.aborted) return { stopReason: "cancelled" };
    // Updates go out in event order, and all of them before the prompt response.
    let sent: Promise<void> = Promise.resolve();
    const send = (update: acp.SessionUpdate) => {
      sent = sent.then(() => client.notify("session/update", { sessionId: session.id, update }));
    };
    session.updates.send = send;
    // Each tool call as its `tool_call` update announced it; its permission request repeats these.
    const announced = new Map<string, acp.ToolCallUpdate>();
    let permissionCancelled = false;
    session.updates.decide = async (toolCallId) => {
      const decision = await decideToolCall(session, announced.get(toolCallId), client, () => sent, cancelled);
      if (decision === "cancelled") permissionCancelled = true;
      return decision;
    };
    const unsubscribe = session.pi.subscribe((event) => {
      const update = toSessionUpdate(event, (toolName) => toolTitle(session.pi, toolName));
      if (update?.sessionUpdate === "tool_call") {
        const { toolCallId, title, kind, rawInput } = update;
        announced.set(toolCallId, { toolCallId, title, kind, rawInput });
      }
      if (update) send(update);
    });
    // Not awaited: Pi's abort waits for the run to settle, which `prompt()` below also does.
    const abortRun = () => void session.pi.abort().catch(() => undefined);
    cancelled.addEventListener("abort", abortRun, { once: true });
    try {
      await session.pi.prompt(promptText(prompt), {
        // The user's text goes to the model verbatim: never run as a Pi command ("/mcp") or
        // expanded as a skill or prompt template.
        expandPromptTemplates: false,
        // Pi forgets an abort requested before its run is marked started (during its input
        // hooks and auth check). Once started, an abort aborts the run as soon as it exists.
        preflightResult: (disposition) => {
          if (disposition === "started" && cancelled.aborted) abortRun();
        },
      });
    } catch (error) {
      throw internalError(error instanceof Error ? error.message : String(error));
    } finally {
      cancelled.removeEventListener("abort", abortRun);
      unsubscribe();
      session.updates.send = undefined;
      session.updates.decide = undefined;
      await sent;
    }
    return { stopReason: permissionCancelled || cancelled.aborted ? "cancelled" : stopReasonOf(session.pi) };
  }

  /**
   * Stop a session that has left the session table: end its running turn first (a turn waiting
   * for a permission answer would otherwise keep Pi's run, and so the stop, waiting forever),
   * then stop the Pi session and its MCP servers.
   */
  async function stopSession(session: UsherSession): Promise<void> {
    session.turn?.abort();
    await closePiSession(session.pi);
  }

  // Set once the connection has closed. A session that finishes starting after that is stopped
  // instead of joining the session table, and `stopped` waits for the starts still running.
  let connectionClosed = false;
  let markConnectionClosed!: () => void;
  const whenConnectionClosed = new Promise<never>((_, reject) => {
    markConnectionClosed = () => reject(internalError("The connection closed while the session was starting."));
  });
  whenConnectionClosed.catch(() => undefined);
  const starting = new Set<Promise<unknown>>();

  /**
   * Run `store` as a live session in `cwd` with the client's MCP servers, and add it to the
   * session table. On failure, or when the connection closes first, nothing is left running:
   * no Pi session, no MCP server process.
   */
  async function startSession(
    cwd: string,
    mcpServers: readonly acp.McpServer[],
    store: SessionManager,
    model: Model<Api> | undefined,
  ): Promise<UsherSession> {
    const run = buildSession(cwd, mcpServers, store, model);
    starting.add(run);
    try {
      return await run;
    } finally {
      starting.delete(run);
    }
  }

  async function buildSession(
    cwd: string,
    mcpServers: readonly acp.McpServer[],
    store: SessionManager,
    model: Model<Api> | undefined,
  ): Promise<UsherSession> {
    const mcp = sessionMcpServers(mcpServers, {
      callTimeoutSeconds: options.mcp?.callTimeoutSeconds ?? MCP_CALL_TIMEOUT_SECONDS,
      startupTimeoutMs: options.mcp?.startupTimeoutMs ?? MCP_STARTUP_TIMEOUT_MS,
      logPath: path.join(options.agentDir, "mcp.log"),
    });
    const updates: UpdateSink = {};
    const pi = await createPiSession(options, cwd, [mcp.extension, permissionExtension(updates), toolProgressExtension(updates)], {
      sessionManager: store,
      model,
    });
    let offer: ModelOffer;
    try {
      await Promise.race([mcp.ready(), whenConnectionClosed]);
      offer = await offerModels(options.modelRuntime, pi.model);
      if (connectionClosed) await whenConnectionClosed;
    } catch (error) {
      // No half-built session: stop it and its MCP server processes.
      await closePiSession(pi);
      if (error instanceof McpServerStartError) throw internalError(error.message);
      throw error;
    }
    const session: UsherSession = { id: pi.sessionId, pi, modeId: profile.modes.currentModeId, updates, offer };
    sessions.set(session.id, session);
    return session;
  }

  /** Loads of one session id run one after another, so two never open the same file. */
  const loading = new Map<string, Promise<unknown>>();
  async function oneLoadAtATime<T>(sessionId: string, load: () => Promise<T>): Promise<T> {
    const run = (loading.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(load);
    loading.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (loading.get(sessionId) === run) loading.delete(sessionId);
    }
  }

  /**
   * Whether a tool call that is about to run may run, by the session's mode at this moment.
   * In a mode that asks, the client is asked through `session/request_permission` (after the
   * call's announcement has been sent) and only the allow option lets it run. Waits for the
   * answer with no timeout, unless the turn is cancelled: then the decision is `cancelled` at
   * once and an answer that comes later is ignored. Throws if the request fails; the caller
   * treats that as no answer.
   */
  async function decideToolCall(
    session: UsherSession,
    toolCall: acp.ToolCallUpdate | undefined,
    client: acp.AgentContext,
    announcementsSent: () => Promise<void>,
    cancelled: AbortSignal,
  ): Promise<ToolDecision> {
    if (cancelled.aborted) return "cancelled";
    if (profile.autoApproveModes.includes(session.modeId)) return "run";
    // Never ask about a call the client was not shown: Hallpass could only reject it.
    if (!toolCall) return "unanswered";
    await announcementsSent();
    if (cancelled.aborted) return "cancelled";
    const response = await unlessAborted(
      client.request("session/request_permission", {
        sessionId: session.id,
        toolCall,
        options: [ALLOW_OPTION, REJECT_OPTION],
      }),
      cancelled,
    );
    // Whatever the client answered, an answer after the cancel does not let the call run.
    if (cancelled.aborted) return "cancelled";
    const outcome = response?.outcome;
    if (outcome?.outcome === "selected" && outcome.optionId === ALLOW_OPTION.optionId) return "run";
    if (outcome?.outcome === "selected" && outcome.optionId === REJECT_OPTION.optionId) return "refused";
    if (outcome?.outcome === "cancelled") return "cancelled";
    return "unanswered";
  }

  /**
   * Models can become usable or unusable outside ACP (a login or an expired credential in Pi's
   * own store). Tell the client when the offer differs from the one it last saw; a change the
   * client asked for itself is answered in that response and never announced here.
   */
  async function announceModelChanges(session: UsherSession, client: acp.AgentContext): Promise<void> {
    const offer = await offerModels(options.modelRuntime, session.pi.model);
    const changed = JSON.stringify(offer.configOptions) !== JSON.stringify(session.offer.configOptions);
    session.offer = offer;
    if (changed) {
      await client.notify("session/update", {
        sessionId: session.id,
        update: { sessionUpdate: "config_option_update", configOptions: offer.configOptions },
      });
    }
  }

  function getSession(sessionId: string): UsherSession {
    const session = sessions.get(sessionId);
    if (!session) throw new acp.RequestError(-32002, `Session not found: ${sessionId}`);
    return session;
  }

  const connection = app.connect(stream);
  const stopped = connection.closed.then(async () => {
    connectionClosed = true;
    markConnectionClosed();
    const open = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled([...open.map(stopSession), ...starting]);
  });
  return Object.assign(connection, { stopped });
}
