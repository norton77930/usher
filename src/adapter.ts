// ACP adapter: serves the Agent Client Protocol on a stream and runs each ACP session as
// a Pi session built from a profile. It knows nothing about browsers.
//
// Where later work plugs in:
// - createPiSession(): how a Pi session is built (extensions such as the permission hook,
//   persistent session storage). The session's MCP servers come from mcp-servers.ts.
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
    model: options.model,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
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
      throw internalError(last.errorMessage ?? "The model request failed.");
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
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
      },
      agentInfo: { name: "usher", version: USHER_VERSION },
      authMethods: [],
    }))
    .onRequest("session/new", async ({ params }) => {
      const mcp = sessionMcpServers(params.mcpServers, {
        callTimeoutSeconds: options.mcp?.callTimeoutSeconds ?? MCP_CALL_TIMEOUT_SECONDS,
        startupTimeoutMs: options.mcp?.startupTimeoutMs ?? MCP_STARTUP_TIMEOUT_MS,
        logPath: path.join(options.agentDir, "mcp.log"),
      });
      const updates: UpdateSink = {};
      const pi = await createPiSession(options, params.cwd, [
        mcp.extension,
        permissionExtension(updates),
        toolProgressExtension(updates),
      ]);
      let offer: ModelOffer;
      try {
        await mcp.ready();
        offer = await offerModels(options.modelRuntime, pi.model);
      } catch (error) {
        // No half-built session: stop it and its MCP server processes.
        await closePiSession(pi);
        if (error instanceof McpServerStartError) throw internalError(error.message);
        throw error;
      }
      const session: UsherSession = { id: pi.sessionId, pi, modeId: profile.modes.currentModeId, updates, offer };
      sessions.set(session.id, session);
      return {
        sessionId: session.id,
        modes: { currentModeId: session.modeId, availableModes: profile.modes.availableModes },
        configOptions: offer.configOptions,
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
    const open = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(open.map((session) => closePiSession(session.pi)));
  });
  return Object.assign(connection, { stopped });
}
