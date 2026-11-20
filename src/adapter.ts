// ACP adapter: serves the Agent Client Protocol on a stream and runs each ACP session as
// a Pi session built from a profile. It knows nothing about browsers.
//
// Where later work plugs in:
// - createPiSession(): how a Pi session is built (MCP servers, extensions such as the
//   permission hook, persistent session storage).
// - toSessionUpdate(): how Pi session events become ACP `session/update` notifications.
// - AdapterOptions.modelRuntime / model: which models a session can use. model-options.ts
//   turns them into the ACP model option and the missing-credential error.
// - serveAcp(): the table of ACP methods. Unregistered methods answer "method not found".
import fs from "node:fs";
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
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { credentialProblem, MODEL_CONFIG_ID, offerModels, type ModelOffer } from "./model-options.ts";
import type { Profile } from "./profile.ts";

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
}

/** One ACP session and the Pi session behind it. */
interface UsherSession {
  id: string;
  pi: AgentSession;
  modeId: string;
  /** The model offer the client last saw: sent in a response or in `config_option_update`. */
  offer: ModelOffer;
}

/** Pi 1.5.2's built-in tools. The ones a profile does not keep are removed from the registry. */
const PI_BUILTIN_TOOLS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];

const USHER_VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/**
 * Build a Pi session for `profile` that loads nothing implicitly from disk: no extensions,
 * skills, prompt templates, themes, context files, settings or system prompt files.
 */
async function createPiSession(options: AdapterOptions, cwd: string): Promise<AgentSession> {
  const { profile } = options;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  // Pi extensions for this session (later: MCP servers, permission hook).
  const extensionFactories: ExtensionFactory[] = [];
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
  return session;
}

/**
 * Map one Pi session event to the ACP update it produces, if any. Events Pi emits for the
 * system and user messages, turn boundaries and settling produce nothing.
 */
export function toSessionUpdate(event: AgentSessionEvent): acp.SessionUpdate | undefined {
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

/** Serve ACP on `stream` until the connection closes. */
export function serveAcp(stream: acp.Stream, options: AdapterOptions): acp.AgentConnection {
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
      const pi = await createPiSession(options, params.cwd);
      const offer = await offerModels(options.modelRuntime, pi.model);
      const session: UsherSession = { id: pi.sessionId, pi, modeId: profile.modes.currentModeId, offer };
      sessions.set(session.id, session);
      return {
        sessionId: session.id,
        modes: { currentModeId: session.modeId, availableModes: profile.modes.availableModes },
        configOptions: offer.configOptions,
      };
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
      await announceModelChanges(session, client);
      const problem = await credentialProblem(options.modelRuntime, session.pi.model);
      if (problem) throw internalError(problem);
      // Updates go out in event order, and all of them before the prompt response.
      let sent: Promise<void> = Promise.resolve();
      const unsubscribe = session.pi.subscribe((event) => {
        const update = toSessionUpdate(event);
        if (!update) return;
        sent = sent.then(() => client.notify("session/update", { sessionId: session.id, update }));
      });
      try {
        await session.pi.prompt(promptText(params.prompt));
      } catch (error) {
        throw internalError(error instanceof Error ? error.message : String(error));
      } finally {
        unsubscribe();
        await sent;
      }
      return { stopReason: stopReasonOf(session.pi) };
    });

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
  void connection.closed.then(() => {
    for (const session of sessions.values()) session.pi.dispose();
    sessions.clear();
  });
  return connection;
}
