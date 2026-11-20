#!/usr/bin/env node
// Bin entry: serves ACP on stdio with the browser profile. Wiring only.
// stdout carries protocol messages only; every diagnostic goes to stderr.
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { serveAcp } from "./adapter.ts";
import { browserProfile } from "./profile.ts";

// Anything that would print to stdout through console goes to stderr instead.
console.log = console.info = console.debug = console.error;

// Credentials: Pi's own handling (its auth file and provider environment variables).
// Usher never reads or prints a credential itself.
const modelRuntime = await ModelRuntime.create({
  authPath: path.join(getAgentDir(), "auth.json"),
  modelsPath: null,
});

// Usher's own Pi agent directory, so nothing is picked up from the user's ~/.pi/agent.
const usherHome = process.env.USHER_HOME ?? path.join(os.homedir(), ".usher");

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
const connection = serveAcp(stream, {
  profile: browserProfile,
  modelRuntime,
  agentDir: path.join(usherHome, "pi-agent"),
});
process.stderr.write("usher: serving ACP on stdio\n");
// Exit once the client closed the connection and every session's MCP servers stopped.
void connection.stopped.then(() => process.exit(0));
