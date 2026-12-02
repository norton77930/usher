#!/usr/bin/env node
// Bin entry: with no arguments, serves ACP on stdio with the browser profile; otherwise runs a
// command (cli.ts). Wiring only. While serving, stdout carries protocol messages only and every
// diagnostic goes to stderr.
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { serveAcp } from "./adapter.ts";
import { usherHome } from "./paths.ts";
import { browserProfile } from "./profile.ts";
import { authFileReadError, openUsherModels, type UsherModels } from "./sign-ins.ts";

// Anything that would print to stdout through console goes to stderr instead.
console.log = console.info = console.debug = console.error;

const args = process.argv.slice(2);
if (args.length > 0) {
  const { runCommand } = await import("./cli.ts");
  // An unexpected failure is one fixed line: the error's text (and its cause) could quote a file.
  // Pi's auth file that cannot be read is named with the system's code, and nothing it holds.
  const code = await runCommand(args).catch((error: unknown) => {
    const unreadable = authFileReadError(error);
    process.stderr.write(unreadable ? `usher: ${unreadable.message}.\n` : "usher: the command failed unexpectedly.\n");
    return 1;
  });
  process.exit(code);
}

// ACP is served at once. Pi's package (seconds to load) and its model runtime (credential checks)
// are created once `initialize` has been answered; the requests that need models wait for them
// (Hallpass 042 R-564). Credentials: Pi's own handling (its auth file and provider environment
// variables), limited to the sign-ins Usher uses (sign-ins.ts, Hallpass 042 D-042-6). Usher never
// reads or prints a credential itself.
let models: Promise<UsherModels> | undefined;
const usherModels = () => (models ??= openUsherModels());

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
const connection = serveAcp(stream, {
  profile: browserProfile,
  modelRuntime: async () => (await usherModels()).runtime,
  refusedSignIns: async (options) => (await usherModels()).credentials.refusedSignIns(options),
  // Usher's own Pi agent directory, so nothing is picked up from the user's ~/.pi/agent.
  agentDir: path.join(usherHome(), "pi-agent"),
});
process.stderr.write("usher: serving ACP on stdio\n");
// Exit once the client closed the connection and every session's MCP servers stopped.
void connection.stopped.then(() => process.exit(0));
