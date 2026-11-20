// Test harness shared by every Usher test: an ACP client from the same SDK, connected
// in memory to the Usher adapter, with a scripted stand-in model (Pi's faux provider).
// No network, no credential, and every Pi directory points at a fresh temporary folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider, type FauxProviderHandle, type Provider } from "@earendil-works/pi-ai";
import { serveAcp } from "../src/adapter.ts";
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

// Keep the suite offline and credential-free whatever the developer's shell holds: Pi
// reads provider keys from environment variables, so drop the ones that look like keys.
for (const name of Object.keys(process.env)) {
  if (/(API_KEY|AUTH_TOKEN|_TOKEN|SECRET|^AWS_|^GOOGLE_|^AZURE_)/i.test(name)) delete process.env[name];
}

export interface HarnessOptions {
  /**
   * "default": providers `faux` (faux-1, faux-2) and `faux-b` (b-1) are usable and new sessions
   * start on faux/faux-1; provider `vault` (vault-1) is usable only once a key is set for it.
   * "none": only `vault` exists, so no model is usable and new sessions have no model.
   */
  models?: "default" | "none";
  profile?: Profile;
  /** Register more client-side handlers (for example `session/request_permission`). */
  configureClient?: (app: acp.ClientApp) => acp.ClientApp;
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

function pipePair(onAgentOutput: (chunk: Uint8Array) => void) {
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      onAgentOutput(chunk);
      controller.enqueue(chunk);
    },
  });
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  return {
    agentStream: acp.ndJsonStream(agentToClient.writable, clientToAgent.readable),
    clientStream: acp.ndJsonStream(clientToAgent.writable, agentToClient.readable),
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
  const agentDir = tempDir("agent");
  const cwd = tempDir("cwd");
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-1", name: "Faux One", reasoning: true }, { id: "faux-2", name: "Faux Two" }],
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
  const { agentStream, clientStream } = pipePair((chunk) => outputChunks.push(decoder.decode(chunk, { stream: true })));
  const agentConnection = serveAcp(agentStream, {
    profile: options.profile ?? browserProfile,
    modelRuntime,
    model: noModels ? undefined : faux.getModel("faux-1"),
    agentDir,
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
    fauxB,
    vault,
    modelRuntime,
    agentOutput: () => outputChunks.join(""),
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
      await agentConnection.closed;
      for (const dir of [agentDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}
