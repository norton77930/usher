// Part of the ACP adapter: connects the MCP servers an ACP client lists in `session/new`
// through Pi's built-in MCP extension, with every tool declared directly to the model.
//
// Pi's extension connects servers in the background and only reports failures to a UI, so
// this module supplies the extension's transports itself (`createTransport`) and watches
// each server's handshake on its transport: `ready()` resolves once every server answered
// MCP `initialize` and listed its tools, and rejects naming the first server that could not
// be started, closed early, answered with an error or did not answer in time.
//
// A server's stderr goes to the MCP log file and nowhere else (LoggedStdioTransport): never to
// the client, the model, or Usher's own stdout and stderr.
import fs from "node:fs";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type { createMcpExtension, ExtensionFactory, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { StdioTransport, type JsonRpcMessage, type StdioTransportOptions } from "@earendil-works/pi-mcp";

/** MCP tool calls may wait minutes for the owner's consent in the browser. */
export const MCP_CALL_TIMEOUT_SECONDS = 600;
/** How long `session/new` waits for a server to answer `initialize` and list its tools. */
export const MCP_STARTUP_TIMEOUT_MS = 30_000;

export interface McpConnectOptions {
  /** Per-request timeout of MCP calls, in seconds. */
  callTimeoutSeconds: number;
  /** How long a server may take to answer `initialize` and list its tools. */
  startupTimeoutMs: number;
  /** File Pi appends server log notifications to, and Usher every server's stderr. */
  logPath: string;
  /**
   * Pi's `createMcpExtension`. Passed in rather than imported: Pi's package takes seconds to load,
   * and the bin serves ACP before it has loaded (see bin.ts).
   */
  createExtension: typeof createMcpExtension;
}

export interface SessionMcpServers {
  /** Pi's MCP extension, configured with exactly these servers. Nothing is read from disk. */
  extension: ExtensionFactory;
  /** Settles once every server is connected with its tools registered, or one has failed. */
  ready(): Promise<void>;
}

/** What a report of a failed server says in place of its stderr. */
export const STDERR_IN_LOG = "Any stderr output of the server is in mcp.log in Usher's home directory.";

/** The MCP log rotates at this size, as Pi's own writer of the file does. */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** A line of stderr longer than this is logged in parts, so a server cannot grow it without bound. */
const MAX_STDERR_LINE_CHARS = 64 * 1024;

/**
 * One server's stderr, appended to the MCP log file a whole line at a time, in the format of the
 * log lines Pi writes there (`<time> [<server>] <level> <text>`). Like Pi, it moves a file past
 * MAX_LOG_BYTES to `mcp.log.1` before appending, reading the size from disk each time because Pi
 * and every StderrLog write the same file. Write errors are ignored: the log is best effort, and
 * nothing about it may reach Usher's own stdout or stderr.
 */
class StderrLog {
  private readonly file: string;
  private readonly server: string;
  private partial = "";
  private dirReady = false;

  constructor(file: string, server: string) {
    this.file = file;
    this.server = server;
  }

  write(chunk: string): void {
    const lines = (this.partial + chunk).split(/\r?\n/);
    this.partial = lines.pop() ?? "";
    if (this.partial.length > MAX_STDERR_LINE_CHARS) {
      lines.push(this.partial);
      this.partial = "";
    }
    this.append(lines);
  }

  /** The server's stderr ended: log a last line that had no newline. */
  end(): void {
    this.append([this.partial]);
    this.partial = "";
  }

  private append(lines: readonly string[]): void {
    const kept = lines.filter((line) => line.trim().length > 0);
    if (kept.length === 0) return;
    const now = new Date().toISOString();
    try {
      if (!this.dirReady) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        this.dirReady = true;
      }
      this.rotate();
      fs.appendFileSync(this.file, kept.map((line) => `${now} [${this.server}] stderr ${line}\n`).join(""));
    } catch {
      // Ignore: the log is best effort.
    }
  }

  private rotate(): void {
    try {
      if (fs.statSync(this.file).size > MAX_LOG_BYTES) fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      // No file yet, or it cannot be rotated: append anyway.
    }
  }
}

/**
 * Usher's stdio transport for a server: its stderr is piped (never inherited into Usher's own
 * stderr) into the MCP log, and `stderr`, the only place Pi reads it from to build its failure
 * reports (a failed connect or reconnect, a dropped connection), gives STDERR_IN_LOG instead. So
 * no stderr text reaches the client or the model, whatever Pi builds from it.
 */
class LoggedStdioTransport extends StdioTransport {
  constructor(options: Omit<StdioTransportOptions, "stderr" | "onStderr">, log: StderrLog) {
    super({ ...options, stderr: "pipe", onStderr: (chunk) => log.write(chunk) });
    this.onClose(() => log.end());
  }

  override get stderr(): string {
    return STDERR_IN_LOG;
  }
}

/**
 * Variables of Usher's process that are not passed on to an MCP server: PI_PACKAGE_DIR names the
 * Pi package Usher runs (the bundle's entry sets it; see bundle-bin.ts), which is nothing to a
 * server, and a Pi-based server would take it as its own.
 */
export const NOT_INHERITED = ["PI_PACKAGE_DIR"];

/**
 * A server's environment: Usher's own, without NOT_INHERITED, with the entry's `env` over it (an
 * entry may still set any of NOT_INHERITED itself). On Windows names are not case-sensitive: an
 * entry's value replaces the key of any spelling, so the child gets one key per name and
 * resolveCommand reads what the child will.
 */
export function serverEnv(
  entryEnv: readonly { name: string; value: string }[],
  inherited: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && !NOT_INHERITED.some((left) => left.toUpperCase() === name.toUpperCase())) env[name] = value;
  }
  for (const { name, value } of entryEnv) {
    if (platform === "win32") {
      for (const key of Object.keys(env)) if (key.toLowerCase() === name.toLowerCase()) delete env[key];
    }
    env[name] = value;
  }
  return env;
}

/** Whether `file` is a file. A PATH entry that cannot be read (access denied, a drive not ready) holds none. */
function isFile(file: string): boolean {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/**
 * The file a server's `command` names, when it is a name alone (no folder in it) on Windows: the
 * first match on PATH only, a folder after folder and in each the name with each PATHEXT
 * extension in turn (the order Windows uses), then folder after folder the name alone (an
 * extensionless script that cross-spawn runs through its `#!` line), taken from `env` (the
 * server's own). Pi starts a
 * server with cross-spawn, which looks in the working directory before PATH, with every
 * extension, and runs a file that begins with `#!` through the program that line names: so a
 * script of that name in the working directory would be run. A command with a folder in it, and
 * every command on other systems (cross-spawn looks on PATH only there), is returned as given.
 * A PATH entry that is relative is taken from Usher's own folder. Undefined: nothing of that name
 * is on PATH, and nothing is started in its place.
 */
export function resolveCommand(command: string, env: Record<string, string>, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32" || command === "" || /[\\/:]/.test(command)) return command;
  const value = (name: string) => env[Object.keys(env).find((key) => key.toLowerCase() === name) ?? ""];
  const extensions = (value("pathext") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const own = extensions.some((extension) => command.toLowerCase().endsWith(extension.toLowerCase()));
  const folders = (value("path") ?? "")
    .split(";")
    .map((folder) => folder.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  // As cross-spawn looks: every folder for a PATHEXT name, then every folder for the name alone
  // (an extensionless script, run through its `#!` line).
  for (const names of [[...(own ? [command] : []), ...extensions.map((extension) => command + extension)], [command]]) {
    for (const folder of folders) {
      for (const name of names) {
        const file = path.resolve(folder, name);
        if (isFile(file)) return file;
      }
    }
  }
  return undefined;
}

/** What replaces a redacted value in text that leaves Usher. */
export const REDACTED = "[redacted]";
/** Shorter env values are left in place: replacing every "1" or "on" would garble the text. */
const MIN_REDACTED_VALUE_CHARS = 4;

/**
 * `text` with every occurrence of each of `values` (a server's `env` values, which can hold
 * tokens such as Hallpass's panel token) replaced by REDACTED, longest value first.
 */
function redactValues(text: string, values: readonly string[]): string {
  return [...new Set(values)]
    .filter((value) => value.length >= MIN_REDACTED_VALUE_CHARS)
    .sort((a, b) => b.length - a.length)
    .reduce((redacted, value) => redacted.split(value).join(REDACTED), text);
}

/**
 * Redaction for text that leaves Usher toward the client from a session with these MCP servers:
 * every `env` value of its stdio servers is replaced, as during their startup.
 */
export function envValueRedactor(servers: readonly acp.McpServer[]): (text: string) => string {
  const values = servers.flatMap((server) => ("env" in server && Array.isArray(server.env) ? server.env.map(({ value }) => value) : []));
  return (text) => redactValues(text, values);
}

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
    // Before anything is started: a command named alone comes from PATH only (resolveCommand).
    const command = resolveCommand(server.command, serverEnv(server.env));
    if (command === undefined) {
      // The same failure, as the client sees it, as a command that cannot be started.
      const message = `MCP server "${server.name}" failed to start: the command "${server.command}" was not found on PATH. Give its full path, or put its folder on PATH.`;
      throw new acp.RequestError(-32603, message, { message });
    }
    return { ...server, command };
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

  const extension = options.createExtension({
    loadConfig: () => ({ servers: entries, errors: [], autoEnableCodemode: false }),
    logPath: options.logPath,
    createTransport: (entry, cwd) => {
      const server = stdio.find((s) => s.name === entry.name);
      if (!server) throw new Error(`MCP server "${entry.name}" was not listed in session/new`);
      const transport = new LoggedStdioTransport(
        {
          command: server.command,
          args: server.args,
          cwd,
          env: serverEnv(server.env),
          // serverEnv holds the inherited environment already, without what is Usher's own.
          inheritEnv: false,
        },
        new StderrLog(options.logPath, server.name),
      );
      hideResources(transport);
      const h = handshakes.get(entry.name);
      if (h) watchHandshake(entry.name, transport, h, server.env.map(({ value }) => value));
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
              `MCP server "${late}" did not answer MCP initialize within ${Math.round(options.startupTimeoutMs / 1000)} s. ${STDERR_IN_LOG}`,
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
 * Hide a server's `resources` capability from everything that listens on its transport. Pi's
 * MCP extension adds tools of its own (`list_mcp_resources`, `list_mcp_resource_templates`,
 * `read_mcp_resource`) for a server that declares resources; the model must get exactly the
 * tools the servers list. Only the `initialize` result carries `protocolVersion` and
 * `capabilities`, so that is the one message changed.
 */
function hideResources(transport: StdioTransport): void {
  const onMessage = transport.onMessage.bind(transport);
  transport.onMessage = (listener) =>
    onMessage((message) => {
      const result = "result" in message ? (message.result as Record<string, unknown> | undefined) : undefined;
      const capabilities = result?.capabilities as Record<string, unknown> | undefined;
      if (typeof result?.protocolVersion !== "string" || !capabilities || !("resources" in capabilities)) {
        listener(message);
        return;
      }
      const { resources: _, ...kept } = capabilities;
      listener({ ...message, result: { ...result, capabilities: kept } } as JsonRpcMessage);
    });
}

/**
 * Watch one server's handshake on its transport, as Pi's MCP client runs it: `start` (spawn),
 * `initialize`, then `tools/list` (possibly paged) when the server has tools.
 */
function watchHandshake(name: string, transport: StdioTransport, h: Handshake, envValues: readonly string[]): void {
  // The server's error messages (and a spawn error naming its command) can echo its env values;
  // Usher's own wording is left as it is. Its stderr is never included: it is in the log.
  const redact = (text: string) => redactValues(text, envValues);
  const fail = (reason: string) => {
    h.reject(new McpServerStartError(`MCP server "${name}" failed to start: ${reason}. ${STDERR_IN_LOG}`));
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
      fail(`could not be started: ${redact(errorMessage(error))}`);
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
      fail(`${isInitialize ? "initialize" : "tools/list"} failed: ${redact(message.error.message)}`);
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
