// ACP adapter: serves the Agent Client Protocol on a stream and runs each ACP session as
// a Pi session built from a profile. It knows nothing about browsers.
//
// Where later work plugs in:
// - createPiSession(): how a Pi session is built (extensions such as the permission hook).
//   Whether a tool call runs or asks is decided in permission-gate.ts; acpPermissionRequest()
//   is how the gate asks an ACP client.
//   startSession() runs it for both `session/new` and `session/load`. The session's MCP
//   servers come from mcp-servers.ts; its shell tools' environment from shell-env.ts; its
//   storage from newSessionStore() / openSessionStore().
// - toSessionUpdate(): how Pi session events become ACP `session/update` notifications.
// - AdapterOptions.modelRuntime / model: which models a session can use. model-options.ts
//   turns them into the ACP model option and the missing-credential error.
// - serveAcp(): the table of ACP methods. Unregistered methods answer "method not found".
//
// Pi's package is loaded on first use (loadPi), not imported: it takes seconds to load, and the
// bin serves ACP before it has (`initialize` needs none of it).
import fs from "node:fs";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AgentSession,
  AgentSessionEvent,
  ContextEditEntry,
  ExtensionFactory,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage, ImageContent, Model } from "@earendil-works/pi-ai";
import { credentialProblem, defaultModel, MODEL_CONFIG_ID, offerModels, type ModelOffer } from "./model-options.ts";
import { authFileReadError, type RefusedSignIn } from "./sign-ins.ts";
import type { Profile } from "./profile.ts";
import {
  createPermissionGate,
  permissionExtension,
  type AskUser,
  type GatedToolCall,
  type PermissionChoice,
  type PermissionGate,
  type ToolDecision,
} from "./permission-gate.ts";
import { usherVersion } from "./version.ts";
import { findProgramsOnPathOnly, shellTools } from "./shell-env.ts";
import { projectInstructionFiles } from "./instruction-files.ts";
import { newSessionDir, storedSessionFile } from "./session-store.ts";
import { usherHome } from "./paths.ts";
import { internalError } from "./request-errors.ts";
import { piConfigModule } from "./pi-internals.ts";
import {
  envValueRedactor,
  MCP_CALL_TIMEOUT_SECONDS,
  MCP_STARTUP_TIMEOUT_MS,
  McpServerStartError,
  sessionMcpServers,
} from "./mcp-servers.ts";

export interface AdapterOptions {
  /** The agent flavour every session is built from. */
  profile: Profile;
  /**
   * The model runtime sessions use. Injected so that production wiring (the bin entry,
   * Pi's own credentials) and tests (a scripted model) differ only here. Either the runtime, or a
   * function that creates it: called once, right after `initialize` has been answered or when a
   * request first needs models, whichever comes first. Every request that needs models waits for
   * it; if it cannot be created, those requests fail with the reason. (Loading Pi's package blocks
   * the event loop for seconds, so a creation started any earlier would hold back `initialize`.)
   */
  modelRuntime: ModelRuntime | (() => Promise<ModelRuntime>);
  /**
   * The stored sign-ins the model runtime does not use (sign-ins.ts), named in the error a prompt
   * gets for lack of a credential. Unset: none. `signal` aborts when the turn is cancelled; the
   * read then stops waiting and rejects.
   */
  refusedSignIns?: (options?: { signal?: AbortSignal }) => Promise<readonly RefusedSignIn[]>;
  /**
   * Model for new sessions. Unset: Usher's default table (model-options.ts DEFAULT_MODELS), else
   * Pi picks a default among models with a credential.
   */
  model?: Model<Api>;
  /** Usher-owned Pi agent directory. Never the user's `~/.pi/agent`. */
  agentDir: string;
  /** MCP timeouts. Defaults: 600 s per call, 30 s for a server to start and list its tools. */
  mcp?: { callTimeoutSeconds?: number; startupTimeoutMs?: number };
  /** Pi's automatic retry of a failed model request. Defaults: RETRY. */
  retry?: { maxRetries?: number; baseDelayMs?: number };
  /** Pi's automatic context compaction. Defaults: COMPACTION. */
  compaction?: { reserveTokens?: number; keepRecentTokens?: number };
}

/**
 * Pi's automatic retry (Hallpass 042 U4, Usher issue #10). A model request that fails with a
 * temporary provider error (rate limit, overload, a 5xx status, a dropped stream: pi-ai's
 * isRetryableAssistantError) is sent again after 2 s, 4 s, then 8 s: at most 14 s of waiting per
 * model request. Other errors fail the turn at once. Pi retries only after the failed request has
 * ended its run, so the wait never holds a tool call or a permission request; `session/cancel`
 * ends the wait at once and no further request is made.
 */
const RETRY = { maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 8000 };

/**
 * Pi's automatic compaction, at Pi's own defaults: once the context comes within `reserveTokens`
 * of the model's context window, the older part of the session is replaced in the model's
 * context by a summary the model writes, keeping about the last `keepRecentTokens`. Pi checks at
 * the end of a turn, before a prompt's first model request, and between the tool rounds of a
 * turn, before the next model request. The session
 * file keeps every message; `session/load` replays them all (replayUpdates).
 */
const COMPACTION = { reserveTokens: 16384, keepRecentTokens: 20000 };

/**
 * Sent when a reply that has already shown text is cut off and Pi retries it (after a temporary
 * error, or after compacting for a reply cut at a length limit): the client cannot take back the
 * text it has shown, so the retried reply follows this note.
 */
export const RETRY_NOTE = "\n\n(The reply was cut off; retrying it.)\n\n";

/** One ACP session and the Pi session behind it. */
interface UsherSession {
  id: string;
  pi: AgentSession;
  modeId: string;
  /** Decides whether each tool call runs or asks; one per session, for what the session allowed. */
  gate: PermissionGate;
  /** Where Pi extensions of this session send updates during a prompt. */
  updates: UpdateSink;
  /** The model offer the client last saw: sent in a response or in `config_option_update`. */
  offer: ModelOffer;
  /** The running `session/prompt` turn. `session/cancel` aborts it; unset between turns. */
  turn?: AbortController;
  /** Replaces the env values of this session's MCP servers in text sent to the client. */
  redact: Redact;
}

type Redact = (text: string) => string;
const NO_REDACTION: Redact = (text) => text;

/** Pi 1.5.2's built-in tools. The ones a profile does not keep are removed from the registry. */
const PI_BUILTIN_TOOLS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];

/** Pi's built-in tools that run shell commands: Usher creates them itself (shell-env.ts). */
const SHELL_TOOLS = ["bash", "powershell"];

/**
 * Pi's generated prompt names Pi's README, docs and examples by absolute path, and Usher's package
 * ships none of them: the section is replaced before each run (it can be replaced, not removed).
 */
const NO_PI_DOCS = "Pi's own documentation is not installed with Usher. Do not look for it on disk.";
const withoutPiDocs: ExtensionFactory = (pi) => {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.docs = NO_PI_DOCS;
  });
};

const USHER_VERSION = usherVersion();

/** Pi's package, loaded on first use (Node loads it once). */
function loadPi() {
  return import("@earendil-works/pi-coding-agent");
}

/** What building a Pi session takes from the adapter's options. */
export type PiSessionOptions = Pick<AdapterOptions, "profile" | "agentDir" | "compaction" | "retry">;

/**
 * Build a Pi session for `profile` that loads nothing implicitly from disk: no extensions,
 * skills, prompt templates, themes, settings or system prompt files, and of the context files
 * only the project's instruction files when the profile asks for them. The session's extensions
 * are started here (bound) unless `bind` is false: the terminal interface binds them itself, and
 * a second bind would start every extension (and MCP server) twice.
 */
export async function createPiSession(
  options: PiSessionOptions,
  modelRuntime: ModelRuntime,
  cwd: string,
  extensionFactories: ExtensionFactory[],
  store: { sessionManager: SessionManager; model: Model<Api> | undefined },
  { bind = true }: { bind?: boolean } = {},
): Promise<AgentSession> {
  const { profile } = options;
  const { createAgentSession, DefaultResourceLoader, SettingsManager } = await loadPi();
  const settingsManager = SettingsManager.inMemory({
    // Pi adds attribution headers (OpenRouter, NVIDIA NIM, OpenCode) while install telemetry is on;
    // Usher sends none. Pi reads PI_TELEMETRY before this setting, so a user who sets it keeps Pi's
    // behaviour. The User-Agent does not depend on it.
    enableInstallTelemetry: false,
    compaction: { enabled: true, ...COMPACTION, ...options.compaction },
    retry: { enabled: true, ...RETRY, ...options.retry },
  });
  // Pi reads the setting at each request, and its /settings (usher code) can turn it on: it stays
  // off whatever the session's settings say (terminal.ts also hides the toggle). PI_TELEMETRY is
  // still read first.
  if (typeof settingsManager.getEnableInstallTelemetry !== "function") {
    throw new Error("Pi's SettingsManager.getEnableInstallTelemetry was not found where Usher expects it.");
  }
  settingsManager.getEnableInstallTelemetry = () => false;
  // Pi's generated prompt is used when the loader gives no prompt of its own. An empty string, not
  // undefined, keeps the loader from looking for a prompt file on disk.
  const prompt = profile.systemPrompt;
  const ownPrompt = prompt.kind === "own" ? prompt.text : "";
  const addenda = prompt.kind === "pi-default" ? [prompt.addendum] : [];
  if (prompt.kind === "pi-default") extensionFactories = [withoutPiDocs, ...extensionFactories];
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    // Pi finds the context files of the working directory, its ancestors and its agent directory:
    // only the first two are kept.
    noContextFiles: profile.instructionFiles === "none",
    agentsFilesOverride: ({ agentsFiles }) => ({
      agentsFiles: profile.instructionFiles === "none" ? [] : projectInstructionFiles(agentsFiles, cwd, options.agentDir),
    }),
    systemPrompt: ownPrompt,
    appendSystemPrompt: [],
    systemPromptOverride: () => ownPrompt || undefined,
    appendSystemPromptOverride: () => addenda,
    extensionFactories,
  });
  await resourceLoader.reload();
  // The profile's shell tools, created to run each command without the credential variables.
  const shellToolsKept = profile.builtinTools.some((name) => SHELL_TOOLS.includes(name))
    ? (
        await shellTools(cwd, modelRuntime, { commandPrefix: settingsManager.getShellCommandPrefix(), shellPath: settingsManager.getShellPath() })
      ).filter((tool) => profile.builtinTools.includes(tool.name))
    : undefined;
  const { session } = await createAgentSession({
    cwd,
    agentDir: options.agentDir,
    modelRuntime,
    model: store.model,
    resourceLoader,
    settingsManager,
    sessionManager: store.sessionManager,
    // Pi turns on only some built-in tools by default: `+name` adds each one the profile keeps.
    ...(profile.builtinTools.length === 0 ? { noTools: "builtin" as const } : { tools: profile.builtinTools.map((name) => `+${name}`) }),
    excludeTools: PI_BUILTIN_TOOLS.filter((name) => !profile.builtinTools.includes(name)),
    // They take the place of Pi's built-in tools of the same name.
    customTools: shellToolsKept,
  });
  // Starts the extensions (session_start), which connects the MCP servers.
  if (bind) await session.bindExtensions({});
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

// Session storage: one Pi session file per session, in the profile's own store (session-store.ts):
// for the browser profile `<agentDir>/sessions/<session id>.jsonl` whatever the session's cwd, for
// the coding profile `<agentDir>/coding-sessions/<working directory key>/<session id>.jsonl`. A
// profile looks only in its own store, so an id of another store is an unknown session. Pi
// appends every entry (each user message, assistant message and tool result) to the file
// synchronously as it is produced.

/** The ids Usher hands out (Pi's UUIDv7, lowercase). Any other id names no session file. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function sessionNotFound(sessionId: string): acp.RequestError {
  return new acp.RequestError(-32002, `Session not found: ${sessionId}`);
}

/**
 * A new persistent session. Pi writes a session file only once it holds a message, so the
 * header is written here: a session that was opened but never prompted can still be loaded.
 */
export async function newSessionStore(options: Pick<AdapterOptions, "profile" | "agentDir">, cwd: string): Promise<SessionManager> {
  const { SessionManager } = await loadPi();
  const dir = newSessionDir(options.agentDir, options.profile.sessionStore, cwd);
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
async function openSessionStore(options: AdapterOptions, sessionId: string, cwd: string): Promise<SessionManager> {
  if (!SESSION_ID.test(sessionId)) throw sessionNotFound(sessionId);
  const { SessionManager } = await loadPi();
  const file = storedSessionFile(options.agentDir, options.profile.sessionStore, sessionId);
  if (!file) throw sessionNotFound(sessionId);
  const dir = path.dirname(file);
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

/**
 * Why `text` is not a complete Pi session file for `sessionId`, or undefined when it is. Names
 * no part of the text. Also checks the session the terminal interface continues (terminal.ts).
 */
export function sessionFileProblem(text: string, sessionId: string): string | undefined {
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
async function lastUsedModel(modelRuntime: ModelRuntime, store: SessionManager): Promise<Model<Api> | undefined> {
  const last = store
    .getBranch()
    .filter((entry) => entry.type === "model_change")
    .at(-1);
  if (!last) return undefined;
  const available = await modelRuntime.getAvailable();
  return available.find((model) => model.provider === last.provider && model.id === last.modelId);
}

/**
 * The user and assistant text of a session's stored history, and the pictures of the user's
 * messages, as ACP replay updates in order, each message's chunks in its own order.
 * Read from the session file's entries rather than from what the model sees: after a compaction
 * the model sees a summary instead of the older messages, but the client is shown every message
 * once, as stored. A compaction's summary is never replayed. Pi's context edits apply as for the
 * model, with one exception: a reply Pi edited out (one it retried, or one cut at a length limit)
 * is not replayed when a later reply of the same turn replaced it with text that is replayed, and
 * is replayed when none did (the retry failed, or was cancelled, before any text), since the
 * client was shown it and nothing took its place.
 */
function replayUpdates(store: SessionManager): acp.SessionUpdate[] {
  // The replayed blocks of a message: its non-empty text, and a user's pictures.
  const blocksOf = (role: string, content: unknown): acp.ContentBlock[] => {
    const parts: unknown[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    return parts.flatMap((part): acp.ContentBlock[] => {
      const block = part as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown } | null;
      if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) return [{ type: "text", text: block.text }];
      if (role === "user" && block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
        return [{ type: "image", data: block.data, mimeType: block.mimeType }];
      }
      return [];
    });
  };
  const branch = store.getBranch();
  // The latest edit of each entry; `null` takes it out.
  const edits = new Map<string, ContextEditEntry["replacement"]>();
  for (const entry of branch) if (entry.type === "context_edit") edits.set(entry.targetId, entry.replacement);
  const messages = branch.flatMap((entry) => {
    if (entry.type !== "message") return [];
    const { message } = entry;
    if (message.role !== "user" && message.role !== "assistant") return [];
    const edit = edits.get(entry.id);
    return [{ role: message.role, content: edit ? edit.content : message.content, editedOut: edit === null }];
  });
  // Decided from the end: whether a later reply of the same turn replays text.
  const shown: acp.ContentBlock[][] = new Array(messages.length);
  let textFollows = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const { role, content, editedOut } = messages[index];
    const replayed = blocksOf(role, content);
    if (role === "user") {
      shown[index] = editedOut ? [] : replayed;
      // Earlier messages belong to an earlier turn.
      textFollows = false;
      continue;
    }
    shown[index] = editedOut && textFollows ? [] : replayed;
    if (shown[index].length > 0) textFollows = true;
  }
  return messages.flatMap(({ role }, index): acp.SessionUpdate[] => {
    const sessionUpdate = role === "user" ? "user_message_chunk" : "agent_message_chunk";
    return shown[index].map((block) => ({ sessionUpdate, content: block }));
  });
}

/**
 * The folders the permission gate judges outside the working directory even where it contains
 * them, so a file tool call into one asks (in every mode that asks): Usher's home (its session stores
 * and Pi agent directory), the Pi agent directory this adapter was given, and Pi's agent
 * directory as Pi resolves it, which holds the sign-in file (sign-ins.ts reads
 * `<Pi agent dir>/auth.json`). The terminal interface (terminal.ts) calls it before it moves
 * PI_CODING_AGENT_DIR, so the last one is still the sign-in file's.
 */
export async function usherOwnFolders(agentDir: string): Promise<string[]> {
  const { getAgentDir } = await piConfigModule();
  return [usherHome(), agentDir, getAgentDir()];
}

/** Connects the Pi extensions of a session to its running prompt, if one is running. */
interface UpdateSink {
  send?: (update: acp.SessionUpdate) => void;
  /** Decides whether a tool call of the running prompt may run. Unset: no tool call runs. */
  decide?: (call: GatedToolCall) => Promise<ToolDecision>;
}

/**
 * The ACP option of each permission choice. Hallpass picks by kind; the ids are Usher's own.
 * `allow-for-session` is offered only for the calls the gate says (a shell command of the coding
 * profile); ACP's `allow_always` is the nearest kind, and its name says how far it reaches.
 */
const PERMISSION_OPTIONS: Record<PermissionChoice, acp.PermissionOption> = {
  "allow-once": { optionId: "allow", name: "Allow", kind: "allow_once" },
  "allow-for-session": { optionId: "allow-session", name: "Allow this exact command for the rest of this session", kind: "allow_always" },
  reject: { optionId: "reject", name: "Reject", kind: "reject_once" },
};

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
 * A tool call update as the client may see it: `redact` applied to its title and its text
 * content, the text an MCP server authors (tool names, results, error messages). A server's stderr
 * never gets here: it goes to the MCP log only (mcp-servers.ts). Other updates pass unchanged.
 */
function redactToolCall<T extends acp.SessionUpdate | acp.ToolCallUpdate>(update: T, redact: Redact): T {
  if ("sessionUpdate" in update && update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return update;
  const call = update as T & { title?: string | null; content?: acp.ToolCallContent[] | null };
  return {
    ...call,
    ...(typeof call.title === "string" ? { title: redact(call.title) } : {}),
    ...(Array.isArray(call.content)
      ? {
          content: call.content.map((block) =>
            block.type === "content" && block.content.type === "text"
              ? { ...block, content: { ...block.content, text: redact(block.content.text) } }
              : block,
          ),
        }
      : {}),
  };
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

/**
 * An attached page as the text the model sees. The uri loses the characters that could end its
 * attribute or tag, and the page cannot close the block early.
 */
function attachedPage(uri: string, pageText: string): string {
  const safeUri = uri.replace(/["<>\r\n]/g, "");
  return `<attached-page uri="${safeUri}">\n${pageText.replaceAll("</attached-page>", "<\\/attached-page>")}\n</attached-page>`;
}

/**
 * ACP prompt content as what Pi receives: the text of text blocks, the uri of resource links and
 * the text of embedded resources (as attached pages) joined by newlines, and the image blocks in
 * order. An embedded resource that holds a blob is refused. Audio blocks are dropped.
 */
function promptContent(prompt: acp.ContentBlock[]): { text: string; images: ImageContent[] } {
  const text = prompt
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "resource_link") return block.uri;
      if (block.type === "resource") {
        const resource = block.resource;
        if ("text" in resource && typeof resource.text === "string") return attachedPage(resource.uri, resource.text);
        if ("blob" in resource) {
          throw acp.RequestError.invalidParams(
            { uri: resource.uri },
            `Usher takes attached text only, not the content of ${resource.uri}. Remove it from the prompt.`,
          );
        }
      }
      return "";
    })
    .filter((part) => part.length > 0)
    .join("\n");
  const images = prompt.flatMap((block): ImageContent[] =>
    block.type === "image" ? [{ type: "image", data: block.data, mimeType: block.mimeType }] : [],
  );
  return { text, images };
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

/** `text` cut to MODEL_ERROR_CHARS, with a trailing "…" when cut. */
function capped(text: string): string {
  return text.length > MODEL_ERROR_CHARS ? `${text.slice(0, MODEL_ERROR_CHARS)}…` : text;
}

/** A model error's text as the client may see it: credential-shaped values replaced, then capped. */
function clientSafeModelError(text: string): string {
  return capped(CREDENTIAL_PATTERNS.reduce((t, [pattern, replacement]) => t.replace(pattern, replacement), text));
}

/** Every string in a JSON value with `redact` applied; the same value when nothing changed. */
function redactStrings(value: unknown, redact: Redact): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => redactStrings(item, redact));
    return items.some((item, i) => item !== value[i]) ? items : value;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).map(([key, item]) => [key, redactStrings(item, redact)] as const);
    return entries.some(([key, item]) => item !== (value as Record<string, unknown>)[key]) ? Object.fromEntries(entries) : value;
  }
  return value;
}

/**
 * An error thrown by a request handler as the client may see it: `redact` applied to the message
 * and data the SDK sends. An error with nothing to replace is returned as it is.
 */
function redactedError(error: unknown, redact: Redact): unknown {
  if (error instanceof acp.RequestError) {
    const message = redact(error.message);
    const data = redactStrings(error.data, redact);
    return message === error.message && data === error.data ? error : new acp.RequestError(error.code, message, data);
  }
  const text = (error as { message?: unknown } | null)?.message;
  if (typeof text === "string" && redact(text) !== text) return internalError(redact(text));
  return error;
}

/** `handle()`, with any error it throws passed through namingAuthFile, then redactedError. */
async function redactingErrors<T>(redact: Redact, handle: () => Promise<T>): Promise<T> {
  try {
    return await handle();
  } catch (error) {
    throw redactedError(namingAuthFile(error), redact);
  }
}

/**
 * `error` as the client may see it when Pi's auth file cannot be read (AuthFileReadError, at any
 * request that reads sign-ins): an internal error saying which file and why, never anything it
 * holds. Any other error is returned as it is.
 */
function namingAuthFile(error: unknown): unknown {
  const unreadable = authFileReadError(error);
  return unreadable ? internalError(unreadable.message) : error;
}

/**
 * The ACP stop reason of a finished Pi run, from the last reply the model gave in it, or a JSON-RPC
 * error for a failed one. The reply is the one the run streamed, not the last one in the model's
 * context: Pi can edit a reply out of the context (a reply cut at the length limit that it could not
 * compact for and retry).
 */
function stopReasonOf(last: AssistantMessage | undefined, redact: Redact): acp.StopReason {
  if (!last) throw internalError("The model returned no reply.");
  switch (last.stopReason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "aborted":
      return "cancelled";
    case "error":
      // Redacted before the cap, so a cut cannot leave part of a value behind.
      throw internalError(last.errorMessage ? clientSafeModelError(redact(last.errorMessage)) : "The model request failed.");
    default:
      throw internalError(`Unexpected model stop reason: ${last.stopReason}`);
  }
}

/** The ACP connection, plus `stopped`: settles after it closed and every session (and its MCP servers) stopped. */
export type UsherConnection = acp.AgentConnection & { stopped: Promise<void> };

/**
 * Serve ACP on `stream` until the connection closes. On Windows the process looks for a program it
 * starts by name on PATH only, not in the folder it is started in (Pi's shell tools find the shell
 * with `where`, and MCP servers start by their command): see findProgramsOnPathOnly.
 */
export function serveAcp(stream: acp.Stream, options: AdapterOptions): UsherConnection {
  findProgramsOnPathOnly();
  const { profile } = options;
  const sessions = new Map<string, UsherSession>();

  // The connection is served before the model runtime exists (Hallpass 042 R-564). It is created
  // once; a creation failure is kept, and every request that needs models gets it as its error.
  let runtimeReady: Promise<ModelRuntime> | undefined;
  function startModelRuntime(): Promise<ModelRuntime> {
    if (!runtimeReady) {
      const given = options.modelRuntime;
      runtimeReady = typeof given === "function" ? Promise.resolve().then(given) : Promise.resolve(given);
      runtimeReady.catch(() => undefined);
    }
    return runtimeReady;
  }
  async function modelRuntime(): Promise<ModelRuntime> {
    try {
      return await startModelRuntime();
    } catch (error) {
      const reason = clientSafeModelError(error instanceof Error ? error.message : String(error));
      throw internalError(`Usher could not load its models, so no session can start: ${reason}`);
    }
  }

  const app = acp
    .agent({ name: "usher" })
    .onRequest("initialize", async () => {
      // Once this answer is written (it is, in the promise callbacks that run before any immediate).
      setImmediate(() => void startModelRuntime());
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: false, sse: false },
        },
        agentInfo: { name: "usher", version: USHER_VERSION },
        authMethods: [],
      };
    })
    // Errors of every handler that acts on a running session go through redactingErrors with that
    // session's redaction. A session's own startup (session/new, and the new servers of a
    // session/load) is redacted where the server's text is read (mcp-servers.ts), which leaves
    // Usher's wording as it is: session/new goes through redactingErrors with no redaction, which
    // still names an auth file that cannot be read.
    // Cancelling the request (`$/cancel_request`) stops its Sign-in reads (`signal`).
    .onRequest("session/new", ({ params, signal }) =>
      redactingErrors(NO_REDACTION, async () => {
        const runtime = await modelRuntime();
        const model = options.model ?? (await defaultModel(runtime, { signal }));
        const store = await newSessionStore(options, params.cwd);
        let session: UsherSession;
        try {
          session = await startSession(params.cwd, params.mcpServers, store, model, signal);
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
      }),
    )
    // A load stops the open session it replaces: that session's text is redacted.
    .onRequest("session/load", ({ params, client }) => redactingErrors(redactorOf(params.sessionId), () => loadSession(params, client)))
    .onRequest("session/set_mode", ({ params, client }) =>
      redactingErrors(redactorOf(params.sessionId), async () => {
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
      }),
    )
    .onRequest("session/set_config_option", ({ params }) =>
      redactingErrors(redactorOf(params.sessionId), async () => {
        const session = getSession(params.sessionId);
        const model = params.configId === MODEL_CONFIG_ID && typeof params.value === "string" ? session.offer.models.get(params.value) : undefined;
        if (!model) throw acp.RequestError.invalidParams({ configId: params.configId, value: params.value }, "Unknown option or value");
        await session.pi.setModel(model);
        session.offer = await offerModels(await modelRuntime(), session.pi.model);
        return { configOptions: session.offer.configOptions };
      }),
    )
    .onRequest("session/prompt", ({ params, client }) =>
      redactingErrors(redactorOf(params.sessionId), async () => {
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
      }),
    )
    .onNotification("session/cancel", ({ params }) => {
      // A notification: nothing goes back to the client, whether or not a turn was running.
      sessions.get(params.sessionId)?.turn?.abort();
    });

  /** The redaction of the open session `sessionId` (none if no such session is open). */
  function redactorOf(sessionId: string): Redact {
    return sessions.get(sessionId)?.redact ?? NO_REDACTION;
  }

  /** `session/load`: replace the session if it is open here, reopen it, replay its transcript. */
  async function loadSession(params: acp.LoadSessionRequest, client: acp.AgentContext): Promise<acp.LoadSessionResponse> {
    const session = await oneLoadAtATime(params.sessionId, async () => {
      const runtime = await modelRuntime();
      // Already open here: replace it, so that one live Pi session writes the file.
      const open = sessions.get(params.sessionId);
      if (open) {
        sessions.delete(open.id);
        await stopSession(open);
      }
      const store = await openSessionStore(options, params.sessionId, params.cwd);
      const model = (await lastUsedModel(runtime, store)) ?? options.model ?? (await defaultModel(runtime));
      return startSession(params.cwd, params.mcpServers, store, model);
    });
    for (const update of replayUpdates(session.pi.sessionManager)) {
      await client.notify("session/update", { sessionId: session.id, update });
    }
    return {
      modes: { currentModeId: session.modeId, availableModes: profile.modes.availableModes },
      configOptions: session.offer.configOptions,
    };
  }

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
    let refused: readonly RefusedSignIn[];
    try {
      await announceModelChanges(session, client, cancelled);
      refused = (await options.refusedSignIns?.({ signal: cancelled })) ?? [];
    } catch (error) {
      // Cancelled while a credential read waited (on Pi's auth-file lock, say).
      if (cancelled.aborted) return { stopReason: "cancelled" };
      throw error;
    }
    const problem = await credentialProblem(await modelRuntime(), session.pi.model, refused);
    if (problem) throw internalError(problem);
    const { text, images } = promptContent(prompt);
    // Pi does not refuse this itself: it would send the request with the picture replaced by a note.
    const model = session.pi.model;
    if (images.length > 0 && model && !model.input.includes("image")) {
      throw acp.RequestError.invalidParams(
        { model: `${model.provider}/${model.id}` },
        `The model ${model.provider}/${model.id} takes no pictures. Remove the picture from the prompt or choose another model.`,
      );
    }
    // Cancelled before the Pi run started: the model is never asked.
    if (cancelled.aborted) return { stopReason: "cancelled" };
    // Updates go out in event order, and all of them before the prompt response. Every update of
    // the turn goes out here, redacted, whichever code path produced it.
    let sent: Promise<void> = Promise.resolve();
    const send = (update: acp.SessionUpdate) => {
      const safe = redactToolCall(update, session.redact);
      sent = sent.then(() => client.notify("session/update", { sessionId: session.id, update: safe }));
    };
    session.updates.send = send;
    // Each tool call as its `tool_call` update announced it (redacted); its permission request repeats these.
    const announced = new Map<string, acp.ToolCallUpdate>();
    let permissionCancelled = false;
    const ask = acpPermissionRequest(session, announced, client, () => sent);
    session.updates.decide = async (call) => {
      // The mode at this moment: `session/set_mode` may change it during the turn.
      const decision = await session.gate.decide(call, { modeId: session.modeId, ask, cancelled });
      if (decision === "cancelled") permissionCancelled = true;
      return decision;
    };
    // The last model reply of the turn, and whether the reply being streamed has sent text to the client.
    let lastReply: AssistantMessage | undefined;
    let replyShown = false;
    // Not awaited: Pi's abort waits for the run to settle, which `prompt()` below also does.
    const abortRun = () => void session.pi.abort().catch(() => undefined);
    const unsubscribe = session.pi.subscribe((event) => {
      // Pi can compact before the prompt's run is marked started, so a cancel it forgot (see
      // preflightResult below) would let the summary request go out: stop it as it starts. The same
      // holds for a cancel given through a permission answer, which does not set the signal.
      if (event.type === "compaction_start" && (cancelled.aborted || permissionCancelled)) abortRun();
      if (event.type === "message_start" && event.message.role === "assistant") replyShown = false;
      if (event.type === "message_end" && event.message.role === "assistant") lastReply = event.message;
      // Pi retries after a temporary error, or after compacting for a reply cut at a length limit.
      const retrying =
        event.type === "auto_retry_start" || (event.type === "compaction_end" && event.willRetry && !event.aborted && !!event.result);
      if (retrying && replyShown) {
        send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: RETRY_NOTE } });
      }
      const update = toSessionUpdate(event, (toolName) => toolTitle(session.pi, toolName));
      if (update?.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text.length > 0) {
        replyShown = true;
      }
      if (update?.sessionUpdate === "tool_call") {
        const { toolCallId, title, kind, rawInput } = update;
        announced.set(toolCallId, redactToolCall({ toolCallId, title, kind, rawInput }, session.redact));
      }
      if (update) send(update);
    });
    cancelled.addEventListener("abort", abortRun, { once: true });
    try {
      await session.pi.prompt(text, {
        images,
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
      // A cancelled turn ends as cancelled, however Pi's run came to an end.
      if (permissionCancelled || cancelled.aborted) return { stopReason: "cancelled" };
      // Redacted before the cap, so a cut cannot leave part of a value behind.
      throw internalError(capped(session.redact(error instanceof Error ? error.message : String(error))));
    } finally {
      cancelled.removeEventListener("abort", abortRun);
      unsubscribe();
      session.updates.send = undefined;
      session.updates.decide = undefined;
      await sent;
    }
    return { stopReason: permissionCancelled || cancelled.aborted ? "cancelled" : stopReasonOf(lastReply, session.redact) };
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

  // Set once the connection has closed. From then on no session starts: a start that has not
  // begun is refused, and one still running is stopped instead of joining the session table.
  let connectionClosed = false;
  let markConnectionClosed!: () => void;
  const whenConnectionClosed = new Promise<never>((_, reject) => {
    markConnectionClosed = () => reject(internalError("The connection closed while the session was starting."));
  });
  whenConnectionClosed.catch(() => undefined);

  /**
   * Session work in flight: every operation that starts or stops a session, or may go on to
   * (a whole `session/load` run, queued ones included). `stopped` waits until it is empty.
   */
  const sessionWork = new Set<Promise<unknown>>();
  function tracked<T>(work: Promise<T>): Promise<T> {
    sessionWork.add(work);
    const done = () => sessionWork.delete(work);
    work.then(done, done);
    return work;
  }

  /**
   * Run `store` as a live session in `cwd` with the client's MCP servers, and add it to the
   * session table. On failure, or when the connection closes first, nothing is left running:
   * no Pi session, no MCP server process. `signal` aborts the Sign-in read of the model offer.
   */
  function startSession(
    cwd: string,
    mcpServers: readonly acp.McpServer[],
    store: SessionManager,
    model: Model<Api> | undefined,
    signal?: AbortSignal,
  ): Promise<UsherSession> {
    if (connectionClosed) return Promise.reject(internalError("The connection closed before the session could start."));
    return tracked(buildSession(cwd, mcpServers, store, model, signal));
  }

  async function buildSession(
    cwd: string,
    mcpServers: readonly acp.McpServer[],
    store: SessionManager,
    model: Model<Api> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<UsherSession> {
    const runtime = await modelRuntime();
    // Before anything is started that would have to be stopped if this failed.
    const alwaysOutside = await usherOwnFolders(options.agentDir);
    const mcp = sessionMcpServers(mcpServers, {
      callTimeoutSeconds: options.mcp?.callTimeoutSeconds ?? MCP_CALL_TIMEOUT_SECONDS,
      startupTimeoutMs: options.mcp?.startupTimeoutMs ?? MCP_STARTUP_TIMEOUT_MS,
      logPath: path.join(options.agentDir, "mcp.log"),
      createExtension: (await loadPi()).createMcpExtension,
    });
    const updates: UpdateSink = {};
    const pi = await createPiSession(options, runtime, cwd, [mcp.extension, permissionExtension(updates), toolProgressExtension(updates)], {
      sessionManager: store,
      model,
    });
    let offer: ModelOffer;
    try {
      await Promise.race([mcp.ready(), whenConnectionClosed]);
      offer = await offerModels(runtime, pi.model, { signal });
      if (connectionClosed) await whenConnectionClosed;
    } catch (error) {
      // No half-built session: stop it and its MCP server processes.
      await closePiSession(pi);
      if (error instanceof McpServerStartError) throw internalError(error.message);
      throw error;
    }
    const session: UsherSession = {
      id: pi.sessionId,
      pi,
      modeId: profile.modes.currentModeId,
      gate: createPermissionGate(profile, { workingDirectory: cwd, alwaysOutside }),
      updates,
      offer,
      redact: envValueRedactor(mcpServers),
    };
    sessions.set(session.id, session);
    return session;
  }

  /**
   * Loads of one session id run one after another, so two never open the same file. Each run is
   * session work from the moment it is queued: it may stop an open session and start another.
   */
  const loading = new Map<string, Promise<unknown>>();
  async function oneLoadAtATime<T>(sessionId: string, load: () => Promise<T>): Promise<T> {
    const run = tracked((loading.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(load));
    loading.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (loading.get(sessionId) === run) loading.delete(sessionId);
    }
  }

  /**
   * The permission gate's asker for `session`'s running turn: a `session/request_permission`
   * request (sent after the call's announcement has gone out) with the call as its `tool_call`
   * update announced it and one option per offered choice. Throws if the request fails; the
   * gate's caller treats that as no answer.
   */
  function acpPermissionRequest(
    session: UsherSession,
    announced: ReadonlyMap<string, acp.ToolCallUpdate>,
    client: acp.AgentContext,
    announcementsSent: () => Promise<void>,
  ): AskUser {
    return async ({ call, choices }, cancelled) => {
      // Never ask about a call the client was not shown: Hallpass could only reject it.
      const toolCall = announced.get(call.id);
      if (!toolCall) return "unanswered";
      await announcementsSent();
      if (cancelled.aborted) return "cancel";
      const response = await client.request("session/request_permission", {
        sessionId: session.id,
        toolCall,
        options: choices.map((choice) => PERMISSION_OPTIONS[choice]),
      });
      const outcome = response?.outcome;
      if (outcome?.outcome === "cancelled") return "cancel";
      if (outcome?.outcome !== "selected") return "unanswered";
      return choices.find((choice) => PERMISSION_OPTIONS[choice].optionId === outcome.optionId) ?? "unanswered";
    };
  }

  /**
   * Models can become usable or unusable outside ACP (a login or an expired credential in Pi's
   * own store). Tell the client when the offer differs from the one it last saw; a change the
   * client asked for itself is answered in that response and never announced here.
   */
  async function announceModelChanges(session: UsherSession, client: acp.AgentContext, signal?: AbortSignal): Promise<void> {
    const offer = await offerModels(await modelRuntime(), session.pi.model, { signal });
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
  // Once closed, no session joins the table (startSession, buildSession), so after the first pass
  // only work already in flight remains; each pass waits for it all, until none is left.
  const stopped = connection.closed.then(async () => {
    connectionClosed = true;
    markConnectionClosed();
    while (sessions.size > 0 || sessionWork.size > 0) {
      const open = [...sessions.values()];
      sessions.clear();
      for (const session of open) tracked(stopSession(session));
      await Promise.allSettled([...sessionWork]);
    }
  });
  return Object.assign(connection, { stopped });
}
