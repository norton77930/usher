// Part of the ACP adapter: connects the MCP servers an ACP client lists in `session/new`
// through Pi's built-in MCP extension, with every tool declared directly to the model.
//
// Pi's extension connects servers in the background and only reports failures to a UI, so
// this module supplies the extension's transports itself (`createTransport`) and watches
// each server's handshake on its transport: `ready()` resolves once every server answered
// MCP `initialize` and listed its tools, and rejects naming the first server that could not
// be started, closed early, answered with an error or did not answer in time.
import * as acp from "@agentclientprotocol/sdk";
import { createMcpExtension, type ExtensionFactory, type McpServerEntry } from "@earendil-works/pi-coding-agent";
import { StdioTransport, type JsonRpcMessage } from "@earendil-works/pi-mcp";

/** MCP tool calls may wait minutes for the owner's consent in the browser. */
export const MCP_CALL_TIMEOUT_SECONDS = 600;
/** How long `session/new` waits for a server to answer `initialize` and list its tools. */
export const MCP_STARTUP_TIMEOUT_MS = 30_000;

export interface McpConnectOptions {
  /** Per-request timeout of MCP calls, in seconds. */
  callTimeoutSeconds: number;
  /** How long a server may take to answer `initialize` and list its tools. */
  startupTimeoutMs: number;
  /** File Pi appends server log notifications to. */
  logPath: string;
}

export interface SessionMcpServers {
  /** Pi's MCP extension, configured with exactly these servers. Nothing is read from disk. */
  extension: ExtensionFactory;
  /** Settles once every server is connected with its tools registered, or one has failed. */
  ready(): Promise<void>;
}

/** Stderr of a failed server included in the error, at most. */
const STDERR_TAIL_CHARS = 500;

/** A failure of one listed server, with a message that names it. */
export class McpServerStartError extends Error {}

interface Handshake {
  promise: Promise<void>;
  resolve(): void;
  reject(error: McpServerStartError): void;
  settled: boolean;
}

function handshake(): Handshake {
  let resolve!: () => void;
  let reject!: (error: McpServerStartError) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  const h: Handshake = {
    promise,
    settled: false,
    resolve: () => {
      if (h.settled) return;
      h.settled = true;
      resolve();
    },
    reject: (error) => {
      if (h.settled) return;
      h.settled = true;
      reject(error);
    },
  };
  return h;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Prepare the MCP servers of one session. Only stdio servers are accepted (Usher does not
 * advertise http or sse); their `env` entries are merged over Usher's own environment
 * verbatim, without Pi's `$VAR` / `!command` expansion of configured values.
 */
export function sessionMcpServers(servers: readonly acp.McpServer[], options: McpConnectOptions): SessionMcpServers {
  const stdio = servers.map((server) => {
    if (!("command" in server)) {
      throw acp.RequestError.invalidParams(
        { server: server.name },
        `MCP server "${server.name}" uses an unsupported transport; only stdio servers are supported.`,
      );
    }
    return server;
  });

  const handshakes = new Map(stdio.map((server) => [server.name, handshake()]));
  const entries: McpServerEntry[] = stdio.map((server) => ({
    name: server.name,
    config: {
      command: server.command,
      args: server.args,
      exposure: "direct",
      timeout: options.callTimeoutSeconds,
    },
    source: "acp session/new",
    scope: "extension",
  }));

  const extension = createMcpExtension({
    loadConfig: () => ({ servers: entries, errors: [], autoEnableCodemode: false }),
    logPath: options.logPath,
    createTransport: (entry, cwd) => {
      const server = stdio.find((s) => s.name === entry.name);
      if (!server) throw new Error(`MCP server "${entry.name}" was not listed in session/new`);
      const transport = new StdioTransport({
        command: server.command,
        args: server.args,
        cwd,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
        stderr: "pipe",
      });
      const h = handshakes.get(entry.name);
      if (h) watchHandshake(entry.name, transport, h);
      return transport;
    },
  });

  return {
    extension,
    async ready() {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const late = [...handshakes].find(([, h]) => !h.settled)?.[0] ?? "";
          reject(
            new McpServerStartError(
              `MCP server "${late}" did not answer MCP initialize within ${Math.round(options.startupTimeoutMs / 1000)} s.`,
            ),
          );
        }, options.startupTimeoutMs);
      });
      try {
        await Promise.race([Promise.all([...handshakes.values()].map((h) => h.promise)), deadline]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Watch one server's handshake on its transport, as Pi's MCP client runs it: `start` (spawn),
 * `initialize`, then `tools/list` (possibly paged) when the server has tools.
 */
function watchHandshake(name: string, transport: StdioTransport, h: Handshake): void {
  const fail = (reason: string) => {
    const stderr = transport.stderr.trim().slice(-STDERR_TAIL_CHARS);
    h.reject(new McpServerStartError(`MCP server "${name}" failed to start: ${reason}${stderr ? `\n${stderr}` : ""}`));
  };
  // Pi registers the tools in the same tick chain that receives the last tools/list page;
  // resolving after setImmediate lets that finish first.
  const succeed = () => setImmediate(() => h.resolve());

  let initializeId: unknown;
  const listIds = new Set<unknown>();
  let initialized = false;

  const start = transport.start.bind(transport);
  transport.start = async () => {
    try {
      await start();
    } catch (error) {
      fail(`could not be started: ${errorMessage(error)}`);
      throw error;
    }
  };
  const send = transport.send.bind(transport);
  transport.send = (message: JsonRpcMessage) => {
    if ("method" in message && "id" in message) {
      if (message.method === "initialize") initializeId = message.id;
      if (message.method === "tools/list") listIds.add(message.id);
    }
    return send(message);
  };
  transport.onMessage((message) => {
    if (h.settled || !("id" in message) || "method" in message) return;
    const isInitialize = message.id === initializeId;
    if (!isInitialize && !listIds.has(message.id)) return;
    if ("error" in message) {
      fail(`${isInitialize ? "initialize" : "tools/list"} failed: ${message.error.message}`);
      return;
    }
    const result = message.result as { capabilities?: { tools?: unknown }; nextCursor?: string };
    if (isInitialize) {
      initialized = true;
      if (!result.capabilities?.tools) succeed();
    } else if (!result.nextCursor) {
      succeed();
    }
  });
  transport.onClose(() => {
    if (!h.settled) fail(initialized ? "the connection closed while listing tools" : "it exited before answering MCP initialize");
  });
}
