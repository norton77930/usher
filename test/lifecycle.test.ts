// Session lifecycle at the edges: sessions that finish starting after the client went away,
// and sessions replaced while a turn is still running.
import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, test } from "node:test";
import { startUsher } from "./bin-client.ts";
import {
  fakeMcpServer,
  fauxAssistantMessage,
  fauxToolCall,
  HALLPASS_INITIALIZE,
  isRunning,
  startHarness,
  tempDir,
  waitUntil,
  within,
  type Harness,
  type PermissionAnswer,
} from "./harness.ts";

const open: Harness[] = [];
const dirs: string[] = [];
/** MCP server processes a test started that may outlive it (servers that ignore stdin closing). */
const spawned: number[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
  for (const pid of spawned.splice(0)) {
    if (isRunning(pid)) process.kill(pid);
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function usher(options: Parameters<typeof startHarness>[0] = {}): Promise<Harness> {
  const h = await startHarness(options);
  open.push(h);
  return h;
}

function sharedDirs() {
  const shared = { agentDir: tempDir("usher-home"), cwd: tempDir("lifecycle-cwd") };
  dirs.push(shared.agentDir, shared.cwd);
  return shared;
}

/** How long Usher may take to stop everything once the connection closed. */
const STOP_BOUND_MS = 10_000;
/** How long a stopped session's MCP server process may take to exit. */
const EXIT_BOUND_MS = 5_000;

/**
 * Start a session with an MCP server that answers `initialize` only after a delay, close the client
 * as soon as the server received `initialize`, and check that Usher stops that session anyway.
 */
async function closeWhileStarting(h: Harness, start: (entry: ReturnType<typeof fakeMcpServer>["entry"]) => Promise<unknown>) {
  const server = fakeMcpServer({ name: "slow", initDelayMs: 1000 });
  const starting = start(server.entry);
  starting.catch(() => undefined);
  await waitUntil("the MCP server to receive initialize", () => server.initializeReceived());

  h.closeClient();

  await within("Usher to stop after the connection closed", h.stopped, STOP_BOUND_MS);
  const pids = server.starts().map((s) => s.pid);
  assert.equal(pids.length, 1);
  await waitUntil("the MCP server of the late session to exit", () => !pids.some(isRunning), EXIT_BOUND_MS);
}

test("a session/new that finishes starting after the connection closed is stopped with its MCP server", async () => {
  const h = await usher();
  await h.initialize();
  await closeWhileStarting(h, (entry) => h.newSession({ mcpServers: [entry] }));
});

test("a session/load that finishes starting after the connection closed is stopped with its MCP server", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession();
  await first.close();

  const h = await usher(shared);
  await h.initialize();
  await closeWhileStarting(h, (entry) => h.loadSession(sessionId, { mcpServers: [entry] }));
});

test("session/load of a session whose turn waits for permission cancels that turn, runs no tool, and loads", async () => {
  const shared = sharedDirs();
  const h = await usher(shared);
  const before = fakeMcpServer({ name: "before" });
  const { sessionId } = await h.newSession({ mcpServers: [before.entry] });
  // The permission request is never answered.
  h.answerPermissions(() => new Promise<PermissionAnswer>(() => undefined));
  let modelAskedAgain = false;
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__before__click", { selector: "#buy" }, { id: "call_p" })], { stopReason: "toolUse" }),
    () => {
      modelAskedAgain = true;
      return fauxAssistantMessage("This turn should have ended.");
    },
  ]);
  const prompt = h.prompt(sessionId, "Buy it");
  await waitUntil("the permission request", () => h.permissionRequests.length === 1);

  const after = fakeMcpServer({ name: "after" });
  const loaded = h.loadSession(sessionId, { mcpServers: [after.entry] });

  assert.equal((await within("the prompt of the replaced session", prompt, STOP_BOUND_MS)).stopReason, "cancelled");
  await within("the load", loaded, STOP_BOUND_MS);
  assert.deepEqual(before.calls(), [], "the tool did not run");
  assert.equal(modelAskedAgain, false, "the turn did not go on after the load");
  const pids = before.starts().map((s) => s.pid);
  await waitUntil("the replaced session's MCP server to exit", () => !pids.some(isRunning), EXIT_BOUND_MS);

  h.faux.setResponses([fauxAssistantMessage("Hello again.")]);
  assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");
  assert.deepEqual(before.calls(), [], "the tool did not run later either");
  assert.deepEqual(after.calls(), []);
});

test("a connection that closes while session/load still stops the session it replaces waits for that stop", async () => {
  const shared = sharedDirs();
  const h = await usher(shared);
  // Ignores stdin closing, so stopping it takes until Pi kills it: the close lands mid-stop.
  const before = fakeMcpServer({ name: "stubborn", ignoreEof: true });
  const { sessionId } = await h.newSession({ mcpServers: [before.entry] });
  const pids = before.starts().map((s) => s.pid);
  spawned.push(...pids);
  h.answerPermissions(() => new Promise<PermissionAnswer>(() => undefined));
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__stubborn__click", { selector: "#buy" }, { id: "call_p" })], { stopReason: "toolUse" }),
  ]);
  const prompt = h.prompt(sessionId, "Buy it");
  await waitUntil("the permission request", () => h.permissionRequests.length === 1);
  const loaded = h.loadSession(sessionId);
  loaded.catch(() => undefined);
  // The load has taken the session out of the table and is stopping it.
  assert.equal((await within("the prompt of the replaced session", prompt, STOP_BOUND_MS)).stopReason, "cancelled");

  h.closeClient();

  await within("Usher to stop after the connection closed", h.stopped, STOP_BOUND_MS);
  assert.equal(pids.length, 1);
  assert.deepEqual(pids.filter(isRunning), [], "the replaced session's MCP server is gone once Usher has stopped");
});

test("a session/load queued behind another load of the same session starts nothing once the connection closed", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession();
  await first.close();

  const h = await usher(shared);
  await h.initialize();
  const slow = fakeMcpServer({ name: "slow", initDelayMs: 1000 });
  const queued = fakeMcpServer({ name: "queued" });
  const loads = [h.loadSession(sessionId, { mcpServers: [slow.entry] }), h.loadSession(sessionId, { mcpServers: [queued.entry] })];
  for (const load of loads) load.catch(() => undefined);
  await waitUntil("the first load's MCP server to receive initialize", () => slow.initializeReceived());

  h.closeClient();

  await within("Usher to stop after the connection closed", h.stopped, STOP_BOUND_MS);
  const pids = slow.starts().map((s) => s.pid);
  assert.equal(pids.length, 1);
  assert.deepEqual(pids.filter(isRunning), [], "the first load's MCP server is gone once Usher has stopped");
  assert.deepEqual(queued.starts(), [], "the queued load started no MCP server");
});

test("a bin whose stdin closes while a tool call runs exits with 0, reports no error, and its MCP server stops", async (t) => {
  const home = tempDir("closing-home");
  const cwd = tempDir("closing-cwd");
  dirs.push(home, cwd);
  const server = fakeMcpServer();
  const bin = startUsher(t, home, { USHER_TEST_FIRST_TOOL: "mcp__fake__hold" });
  await bin.call("initialize", HALLPASS_INITIALIZE);
  const created = await bin.call("session/new", { cwd, mcpServers: [server.entry] });
  const sessionId: string = created.result?.sessionId;
  assert.ok(sessionId, JSON.stringify(created.error));
  await bin.call("session/set_mode", { sessionId, modeId: "auto" });
  bin.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Wait for the page" }] }).catch(() => undefined);
  await waitUntil("the hold tool to start", () => server.calls().length === 1, 30_000);

  assert.equal(await bin.close(), 0, `exit code; stderr:\n${bin.stderr()}`);

  assert.doesNotMatch(bin.stderr(), /error|unhandled|reject/i);
  const pids = server.starts().map((s) => s.pid);
  await waitUntil("the MCP server to exit", () => !pids.some(isRunning), EXIT_BOUND_MS);
});
