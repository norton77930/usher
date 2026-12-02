// The JSON-RPC errors Usher sends an ACP client, shared by the ACP adapter and the modules it
// starts sessions with (mcp-servers.ts), which cannot import the adapter.
import * as acp from "@agentclientprotocol/sdk";

/** A JSON-RPC internal error whose human-readable reason is also in `data.message`. */
export function internalError(message: string): acp.RequestError {
  return new acp.RequestError(-32603, message, { message });
}
