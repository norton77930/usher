import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import {
  FAKE_MCP_TOOLS,
  FAKE_SCREENSHOT_PNG_BASE64,
  fakeMcpServer,
  fauxAssistantMessage,
  fauxToolCall,
  HELD_MCP_START_LIMIT_MS,
  holdTimer,
  isRunning,
  startHarness,
  tempDir,
  toolsOffered,
  waitUntil,
  type Harness,
} from "./harness.ts";

const open: Harness[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A harness over a shared Usher directory and cwd; a second one stands in for a restarted Usher. */
async function usher(shared: { agentDir: string; cwd: string }, options: Parameters<typeof startHarness>[0] = {}): Promise<Harness> {
  const h = await startHarness({ ...shared, ...options });
  open.push(h);
  return h;
}

function sharedDirs() {
  const shared = { agentDir: tempDir("usher-home"), cwd: tempDir("load-cwd") };
  dirs.push(shared.agentDir, shared.cwd);
  return shared;
}

/** The replayed transcript: `user:` / `agent:` text per chunk. */
function transcript(updates: acp.SessionUpdate[]): string[] {
  return updates.flatMap((u) => {
    if (u.sessionUpdate === "user_message_chunk" && u.content.type === "text") return [`user:${u.content.text}`];
    if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") return [`agent:${u.content.text}`];
    return [];
  });
}

test("a session reopened by a restarted Usher replays its transcript before the response, with modes and the model option", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const created = await first.newSession();
  first.faux.setResponses([fauxAssistantMessage("Hi, I am Usher."), fauxAssistantMessage("Second answer.")]);
  await first.prompt(created.sessionId, "Hello");
  await first.prompt(created.sessionId, "Again");
  await first.close();

  const second = await usher(shared);
  const loaded = await second.loadSession(created.sessionId);
  const replayed = transcript(second.updatesFor(created.sessionId));

  assert.deepEqual(replayed, ["user:Hello", "agent:Hi, I am Usher.", "user:Again", "agent:Second answer."]);
  assert.deepEqual(loaded.modes, created.modes);
  assert.deepEqual(loaded.configOptions, created.configOptions);
});

test("session/load replays a user's picture as an image block, in order with the message's text", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const created = await first.newSession();
  first.faux.setResponses([fauxAssistantMessage("Nice picture."), fauxAssistantMessage("Only pictures.")]);
  await first.agent.request("session/prompt", {
    sessionId: created.sessionId,
    prompt: [
      { type: "text", text: "Look:" },
      { type: "image", data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" },
    ],
  });
  await first.agent.request("session/prompt", {
    sessionId: created.sessionId,
    prompt: [{ type: "image", data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" }],
  });
  await first.close();

  const second = await usher(shared);
  await second.loadSession(created.sessionId);
  const replayed = second
    .updatesFor(created.sessionId)
    .flatMap((u) => (u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk" ? [{ update: u.sessionUpdate, content: u.content }] : []));

  const picture = { type: "image", data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" };
  assert.deepEqual(replayed, [
    { update: "user_message_chunk", content: { type: "text", text: "Look:" } },
    { update: "user_message_chunk", content: picture },
    { update: "agent_message_chunk", content: { type: "text", text: "Nice picture." } },
    { update: "user_message_chunk", content: picture },
    { update: "agent_message_chunk", content: { type: "text", text: "Only pictures." } },
  ]);
});

test("session/load replays an attached page as the text the model saw, attached-page block included", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const created = await first.newSession();
  first.faux.setResponses([fauxAssistantMessage("Read it.")]);
  await first.agent.request("session/prompt", {
    sessionId: created.sessionId,
    prompt: [
      { type: "text", text: "Summarize" },
      { type: "resource", resource: { uri: "https://example.com/", mimeType: "text/plain", text: "Example Domain\n\nBody" } },
    ],
  });
  await first.close();

  const second = await usher(shared);
  await second.loadSession(created.sessionId);

  assert.deepEqual(transcript(second.updatesFor(created.sessionId)), [
    'user:Summarize\n<attached-page uri="https://example.com/">\nExample Domain\n\nBody\n</attached-page>',
    "agent:Read it.",
  ]);
});

test("a session that was opened but never prompted can be loaded after a restart", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const created = await first.newSession();
  await first.close();

  const second = await usher(shared);
  const loaded = await second.loadSession(created.sessionId);
  assert.deepEqual(transcript(second.updatesFor(created.sessionId)), []);
  assert.deepEqual(loaded.configOptions, created.configOptions);
  second.faux.setResponses([fauxAssistantMessage("First reply.")]);
  assert.equal((await second.prompt(created.sessionId, "Hello")).stopReason, "end_turn");
});

/** A model-visible message as `role:` plus its text, tool call names or tool result text. */
function contextLine(message: { role: string; content?: unknown }): string {
  const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : ((message.content ?? []) as any[]);
  const parts = blocks.map((b) => (b.type === "text" ? b.text : b.type === "toolCall" ? `call ${b.name}` : `[${b.type}]`));
  return `${message.role}:${parts.join(" ")}`;
}

test("after a load, the next prompt sees the earlier turns, tool calls and tool results as context", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession({ mcpServers: [fakeMcpServer().entry] });
  first.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__navigate", { url: "https://example.com" }, { id: "call_1" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Opened example.com."),
  ]);
  await first.prompt(sessionId, "Open example.com");
  await first.close();

  const second = await usher(shared);
  await second.loadSession(sessionId, { mcpServers: [fakeMcpServer().entry] });
  let seen: string[] = [];
  second.faux.setResponses([
    (context) => {
      seen = context.messages.filter((m) => m.role !== "system").map(contextLine);
      return fauxAssistantMessage("You asked me to open example.com.");
    },
  ]);

  assert.equal((await second.prompt(sessionId, "What did I ask?")).stopReason, "end_turn");

  assert.deepEqual(seen, [
    "user:Open example.com",
    "assistant:call mcp__fake__navigate",
    "toolResult:Navigated to https://example.com",
    "assistant:Opened example.com.",
    "user:What did I ask?",
  ]);
});

test("the MCP servers passed to session/load are connected, their tools offered, and calls reach them", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const before = fakeMcpServer();
  const { sessionId } = await first.newSession({ mcpServers: [before.entry] });
  first.faux.setResponses([fauxAssistantMessage("Ready.")]);
  await first.prompt(sessionId, "Hello");
  await first.close();

  const second = await usher(shared);
  const after = fakeMcpServer({ name: "hallpass" });
  await second.loadSession(sessionId, { mcpServers: [after.entry] });
  assert.equal(after.starts().length, 1, "the server is started during session/load");
  let offered: string[] = [];
  second.faux.setResponses([
    (context) => {
      offered = toolsOffered(context.messages);
      return fauxAssistantMessage([fauxToolCall("mcp__hallpass__click", { selector: "#go" }, { id: "call_c" })], {
        stopReason: "toolUse",
      });
    },
    fauxAssistantMessage("Clicked."),
  ]);

  assert.equal((await second.prompt(sessionId, "Click go")).stopReason, "end_turn");

  assert.deepEqual(offered, FAKE_MCP_TOOLS.map((tool) => `mcp__hallpass__${tool}`).sort());
  assert.deepEqual(after.calls(), [{ tool: "click", arguments: { selector: "#go" } }]);
  assert.deepEqual(before.calls(), []);
  // A loaded session starts in mode default, which asks before every tool call.
  assert.deepEqual(
    second.permissionRequests.map((r) => r.toolCall.toolCallId),
    ["call_c"],
  );
});

test("loading an unknown or malformed session id fails with -32002 Session not found", async () => {
  const shared = sharedDirs();
  const h = await usher(shared);
  const { sessionId } = await h.newSession();
  const unknown = "019a0000-0000-7000-8000-000000000000";
  // Ids that would reach a real session file only through path tricks name no session.
  for (const id of [unknown, `../sessions/${sessionId}`, sessionId.toUpperCase(), `${sessionId}.jsonl`, ""]) {
    await assert.rejects(h.loadSession(id), (error: { code: number; message: string }) => {
      assert.equal(error.code, -32002, id);
      assert.equal(error.message, `Session not found: ${id}`);
      return true;
    });
  }
  assert.deepEqual(transcript(h.updatesFor(unknown)), []);
});

/** The current value of the model option. */
function currentModel(configOptions: acp.SessionConfigOption[] | null | undefined): unknown {
  const option = configOptions?.find((o) => o.type === "select" && o.category === "model");
  return option && "currentValue" in option ? option.currentValue : undefined;
}

test("a loaded session keeps the model it last used, starts in mode default, and its next turn uses that model", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession();
  await first.agent.request("session/set_config_option", { sessionId, configId: "model", value: "faux-b/b-1" });
  first.fauxB.setResponses([fauxAssistantMessage("from b")]);
  await first.prompt(sessionId, "Hello");
  await first.close();

  const second = await usher(shared);
  const loaded = await second.loadSession(sessionId);
  assert.equal(currentModel(loaded.configOptions), "faux-b/b-1");
  assert.equal(loaded.modes?.currentModeId, "default");
  second.fauxB.setResponses([fauxAssistantMessage("still b")]);
  await second.prompt(sessionId, "Again");
  assert.equal(second.fauxB.getPendingResponseCount(), 0, "faux-b answered the turn after the load");
});

test("a loaded session whose last model is no longer offered starts on the default model", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  await first.modelRuntime.setRuntimeApiKey("vault", "test-vault-key");
  const { sessionId } = await first.newSession();
  await first.agent.request("session/set_config_option", { sessionId, configId: "model", value: "vault/vault-1" });
  first.vault.setResponses([fauxAssistantMessage("from vault")]);
  await first.prompt(sessionId, "Hello");
  await first.close();

  // The restarted Usher has no key for vault, so vault-1 is not offered.
  const second = await usher(shared);
  const loaded = await second.loadSession(sessionId);
  assert.equal(currentModel(loaded.configOptions), "faux/faux-1");
});

/** Wait until no process of `pids` runs, up to `ms`; returns the ones still running. */
async function waitForExit(pids: number[], ms = 5000): Promise<number[]> {
  const until = Date.now() + ms;
  for (;;) {
    const alive = pids.filter(isRunning);
    if (alive.length === 0 || Date.now() > until) return alive;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("loading a session that is open in this process replaces it: the old one and its MCP servers stop", async () => {
  const shared = sharedDirs();
  const h = await usher(shared);
  const a = fakeMcpServer({ name: "a" });
  const { sessionId } = await h.newSession({ mcpServers: [a.entry] });
  h.faux.setResponses([fauxAssistantMessage("Reply one.")]);
  await h.prompt(sessionId, "One");

  const b = fakeMcpServer({ name: "b" });
  await h.loadSession(sessionId, { mcpServers: [b.entry] });
  assert.deepEqual(transcript(h.updatesFor(sessionId, "user_message_chunk")), ["user:One"]);
  assert.deepEqual(await waitForExit(a.starts().map((s) => s.pid)), [], "the replaced session's MCP server stopped");

  // Two loads at once: they run one after the other, and only the last one stays open.
  const c = fakeMcpServer({ name: "c" });
  const d = fakeMcpServer({ name: "d" });
  await Promise.all([h.loadSession(sessionId, { mcpServers: [c.entry] }), h.loadSession(sessionId, { mcpServers: [d.entry] })]);
  assert.deepEqual(await waitForExit([...b.starts(), ...c.starts()].map((s) => s.pid)), []);
  assert.ok(isRunning(d.starts()[0].pid), "the last loaded session's MCP server runs");

  h.faux.setResponses([fauxAssistantMessage("Reply two.")]);
  await h.prompt(sessionId, "Two");
  await h.close();

  // One Pi session wrote the file: each turn is stored once.
  const after = await usher(shared);
  await after.loadSession(sessionId);
  assert.deepEqual(transcript(after.updatesFor(sessionId)), ["user:One", "agent:Reply one.", "user:Two", "agent:Reply two."]);
});

/** The one file under `dir` whose name contains `sessionId`. */
function sessionFileOf(dir: string, sessionId: string): string {
  const found = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.includes(sessionId));
  assert.equal(found.length, 1, `one stored file for ${sessionId}: ${found.join(", ")}`);
  return path.join(dir, found[0]);
}

test("a damaged or truncated session file fails session/load with a readable error and leaves nothing running", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession();
  first.faux.setResponses([fauxAssistantMessage("Stored reply.")]);
  await first.prompt(sessionId, "Store this");
  await first.close();
  const file = sessionFileOf(shared.agentDir, sessionId);
  const intact = fs.readFileSync(file, "utf8");

  const damages: [string, string][] = [
    ["cut in the middle of its last entry", intact.slice(0, intact.length - 20)],
    ["empty", ""],
    ["not JSON", "garbage\n"],
    ["header of another session", intact.replace(sessionId, "019a0000-0000-7000-8000-000000000000")],
  ];
  for (const [what, content] of damages) {
    fs.writeFileSync(file, content);
    const h = await usher(shared);
    const server = fakeMcpServer();
    await assert.rejects(h.loadSession(sessionId, { mcpServers: [server.entry] }), (error: any) => {
      assert.equal(error.code, -32603, what);
      assert.match(error.message, new RegExp(`Session ${sessionId} cannot be loaded: its file is damaged`), what);
      assert.equal(error.data?.message, error.message);
      return true;
    });
    assert.deepEqual(server.starts(), [], `${what}: no MCP server started`);
    assert.deepEqual(transcript(h.updatesFor(sessionId)), [], `${what}: nothing replayed`);
    await assert.rejects(h.prompt(sessionId, "Hello"), (error: any) => error.code === -32002, `${what}: no session left open`);
    assert.equal(fs.readFileSync(file, "utf8"), content, `${what}: the file is left as it was`);
  }
});

test("session/load fails naming an MCP server that cannot start, leaves no process, and the session loads later", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession();
  first.faux.setResponses([fauxAssistantMessage("Kept.")]);
  await first.prompt(sessionId, "Keep this");
  await first.close();

  // The start limit expires when "good" has finished its handshake and "silent" has started, not
  // after a span of time: "good" answering after the limit's length shows the machine's speed
  // does not decide which server is named.
  const second = await usher(shared, { mcp: { startupTimeoutMs: HELD_MCP_START_LIMIT_MS } });
  const good = fakeMcpServer({ name: "good", initDelayMs: 2000, readySignal: true });
  const silent = fakeMcpServer({ name: "silent", mode: "silent" });
  const limit = holdTimer(HELD_MCP_START_LIMIT_MS);
  const failed = second.loadSession(sessionId, { mcpServers: [good.entry, silent.entry] });
  failed.catch(() => undefined);
  try {
    await waitUntil("good to finish its handshake and silent to start", () => limit.armed() && good.ready() && silent.starts().length === 1, 60_000);
    limit.expire();
  } finally {
    limit.restore();
  }
  await assert.rejects(failed, (error: any) => {
    assert.equal(error.code, -32603);
    assert.match(error.message, /MCP server "silent" did not answer MCP initialize/);
    return true;
  });
  const pids = [...good.starts(), ...silent.starts()].map((s) => s.pid);
  assert.equal(pids.length, 2);
  assert.deepEqual(await waitForExit(pids), [], "no MCP server process left behind");
  await assert.rejects(second.prompt(sessionId, "Hello"), (error: any) => error.code === -32002, "no half-built session");

  await second.loadSession(sessionId);
  assert.deepEqual(transcript(second.updatesFor(sessionId)), ["user:Keep this", "agent:Kept."]);
});
