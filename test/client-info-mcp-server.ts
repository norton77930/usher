// A minimal stdio MCP server for tests: newline-delimited JSON-RPC 2.0, no dependencies, no tools.
// It writes the `clientInfo` of the MCP `initialize` it receives, as one JSON line, to the file
// named by CLIENT_INFO_RECORD. That is the name and version Pi's MCP client reports, seen from
// outside the Usher process.
import fs from "node:fs";
import readline from "node:readline";

const recordFile = process.env.CLIENT_INFO_RECORD;

const send = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m: any;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.method === "initialize") {
    if (recordFile) fs.appendFileSync(recordFile, `${JSON.stringify(m.params?.clientInfo ?? null)}\n`);
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "client-info", version: "0.0.1" },
      },
    });
  } else if (m.method === "tools/list") {
    send({ jsonrpc: "2.0", id: m.id, result: { tools: [] } });
  } else if (m.method === "ping") {
    send({ jsonrpc: "2.0", id: m.id, result: {} });
  } else if (m.id !== undefined && m.method !== undefined) {
    send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});
rl.on("close", () => process.exit(0));
