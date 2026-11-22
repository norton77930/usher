// Pi's automatic retry of a model request that failed with a temporary provider error (Hallpass
// 042 U4, Usher issue #10). Pi retries after the failed request has ended its run: no tool of the
// failed reply runs, and the wait sits between two model requests, never inside a tool call or a
// permission request.
import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, test } from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import { RETRY_NOTE } from "../src/adapter.ts";
import {
  fakeMcpServer,
  fauxAssistantMessage,
  fauxToolCall,
  startHarness,
  tempDir,
  waitUntil,
  within,
  type Harness,
  type PermissionAnswer,
} from "./harness.ts";

const open: Harness[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function usher(options: Parameters<typeof startHarness>[0] = {}): Promise<Harness> {
  const h = await startHarness(options);
  open.push(h);
  return h;
}

/** Retries that wait 10 ms, 20 ms: fast enough for a test. */
const QUICK_RETRY = { maxRetries: 2, baseDelayMs: 10 };
/** A retry wait at Usher's 8 s cap: longer than PROMPTLY_MS, so a prompt resolved by then did not wait it out. */
const LONG_RETRY = { maxRetries: 2, baseDelayMs: 60_000 };
const PROMPTLY_MS = 5000;

/** A failed model request, with the text it streamed before failing. */
function failed(errorMessage: string, text = "") {
  return fauxAssistantMessage(text, { stopReason: "error", errorMessage });
}

type Message = { role: string; content?: unknown; stopReason?: string; toolCallId?: string };

function messageText(updates: acp.SessionUpdate[]): string {
  return updates
    .map((u) => (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? u.content.text : ""))
    .join("");
}

/** A model-visible message as `role:` plus its text, tool call names or tool result text. */
function contextLine(message: { role: string; content?: unknown }): string {
  const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : ((message.content ?? []) as any[]);
  const parts = blocks.map((b) => (b.type === "text" ? b.text : b.type === "toolCall" ? `call ${b.id}` : `[${b.type}]`));
  return `${message.role}:${parts.join(" ")}`;
}

/** The non-system messages a model request carried. */
function seen(messages: readonly Message[]): string[] {
  return messages.filter((m) => m.role !== "system").map(contextLine);
}

test("a temporary provider error is retried: the turn answers once and the retried request does not carry the failure", async () => {
  const h = await usher({ retry: QUICK_RETRY });
  const { sessionId } = await h.newSession();
  let retried: string[] = [];
  h.faux.setResponses([
    failed("429 Too Many Requests: rate limit reached"),
    (context) => {
      retried = seen(context.messages as Message[]);
      return fauxAssistantMessage("Hello.");
    },
  ]);

  assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");

  assert.equal(h.faux.state.callCount, 2);
  assert.deepEqual(retried, ["user:Hi"]);
  assert.equal(messageText(h.updatesFor(sessionId)), "Hello.");
});

test("a tool call allowed before a retried model request ran once and was asked once", async () => {
  const h = await usher({ retry: QUICK_RETRY });
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  let retried: string[] = [];
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__navigate", { url: "https://example.com" }, { id: "call_1" })], { stopReason: "toolUse" }),
    failed("503 Service Unavailable"),
    (context) => {
      retried = seen(context.messages as Message[]);
      return fauxAssistantMessage("Opened it.");
    },
  ]);

  assert.equal((await h.prompt(sessionId, "Open example.com")).stopReason, "end_turn");

  assert.equal(h.permissionRequests.length, 1);
  assert.deepEqual(server.calls(), [{ tool: "navigate", arguments: { url: "https://example.com" } }]);
  assert.deepEqual(
    h.events.filter((e) => e.includes("call_1")),
    ["tool_call:call_1:pending", "permission:call_1", "tool_call_update:call_1:in_progress", "tool_call_update:call_1:completed"],
  );
  assert.deepEqual(retried, ["user:Open example.com", "assistant:call call_1", "toolResult:Navigated to https://example.com"]);
  assert.equal(messageText(h.updatesFor(sessionId)), "Opened it.");
});

test("a tool call in a reply that failed part way is neither announced nor run, and the retried reply's call is asked once", async () => {
  const h = await usher({ retry: QUICK_RETRY });
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_x" })], {
      stopReason: "error",
      errorMessage: "overloaded_error: Overloaded",
    }),
    fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_y" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Clicked."),
  ]);

  assert.equal((await h.prompt(sessionId, "Buy it")).stopReason, "end_turn");

  assert.deepEqual(h.events.filter((e) => e.includes("call_x")), []);
  assert.deepEqual(
    h.permissionRequests.map((r) => r.toolCall.toolCallId),
    ["call_y"],
  );
  assert.deepEqual(server.calls(), [{ tool: "click", arguments: { selector: "#buy" } }]);
});

test("session/cancel while a retry is waiting ends the turn as cancelled at once, and the model is not asked again", async () => {
  const h = await usher({ retry: LONG_RETRY });
  const { sessionId } = await h.newSession();
  let askedAgain = false;
  h.faux.setResponses([
    failed("529 overloaded"),
    () => {
      askedAgain = true;
      return fauxAssistantMessage("This turn should have ended.");
    },
  ]);

  const prompt = h.prompt(sessionId, "Hi");
  // Pi omits the failed reply from the model's context (a context edit) just before it waits.
  await waitUntil("the retry wait", () => h.sessionEntries(sessionId).some((e) => e.type === "context_edit"));
  await h.cancel(sessionId);

  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
  assert.equal(askedAgain, false);
  assert.equal(h.faux.state.callCount, 1);

  let next: string[] = [];
  h.faux.setResponses([
    (context) => {
      next = seen(context.messages as Message[]);
      return fauxAssistantMessage("Hello again.");
    },
  ]);
  assert.equal((await h.prompt(sessionId, "Hello")).stopReason, "end_turn");
  assert.deepEqual(next, ["user:Hi", "user:Hello"], "the failed reply is not in the next turn's context");
});

test("a cancel at a permission request after a retried model request runs no tool and is not retried", async () => {
  const h = await usher({ retry: QUICK_RETRY });
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.answerPermissions(async (): Promise<PermissionAnswer> => {
    await h.cancel(sessionId);
    return new Promise<PermissionAnswer>(() => undefined);
  });
  let askedAgain = false;
  h.faux.setResponses([
    failed("502 Bad Gateway"),
    fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_p" })], { stopReason: "toolUse" }),
    () => {
      askedAgain = true;
      return fauxAssistantMessage("This turn should have ended.");
    },
  ]);

  assert.equal((await within("the cancelled prompt", h.prompt(sessionId, "Buy it"), PROMPTLY_MS)).stopReason, "cancelled");

  assert.equal(h.permissionRequests.length, 1);
  assert.deepEqual(server.calls(), []);
  assert.equal(h.events.filter((e) => e.includes("call_p")).at(-1), "tool_call_update:call_p:failed");
  assert.equal(askedAgain, false);
  assert.equal(h.faux.state.callCount, 2);
});

test("an error that is not temporary is not retried and reaches the client redacted, as without retry", async () => {
  const h = await usher({ retry: QUICK_RETRY });
  const { sessionId } = await h.newSession();
  const key = "sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lz";
  h.faux.setResponses([failed(`400 invalid_request_error: bad key ${key}`), fauxAssistantMessage("Not asked.")]);

  await assert.rejects(h.prompt(sessionId, "Hi"), (error: { code: number; message: string }) => {
    assert.equal(error.code, -32603);
    assert.match(error.message, /^400 invalid_request_error: bad key \[redacted\]$/);
    return true;
  });
  assert.equal(h.faux.state.callCount, 1);
  assert.ok(!h.agentOutput().includes(key));
});

test("when every retry fails too, the last error reaches the client", async () => {
  const h = await usher({ retry: QUICK_RETRY });
  const { sessionId } = await h.newSession();
  h.faux.setResponses([failed("500 internal error (1)"), failed("500 internal error (2)"), failed("500 internal error (3)")]);

  await assert.rejects(h.prompt(sessionId, "Hi"), (error: { message: string }) => /500 internal error \(3\)/.test(error.message));
  assert.equal(h.faux.state.callCount, 3, "the first request and two retries");
});

test("a reply cut off part way says so before the retried reply, and a reload shows only the retried reply", async () => {
  const { agentDir, cwd } = sharedDirs();
  const h = await usher({ retry: QUICK_RETRY, agentDir, cwd });
  const { sessionId } = await h.newSession();
  h.faux.setResponses([failed("stream ended before message_stop", "The page sa"), fauxAssistantMessage("The page says hello.")]);

  assert.equal((await h.prompt(sessionId, "What does the page say?")).stopReason, "end_turn");

  assert.equal(messageText(h.updatesFor(sessionId)), `The page sa${RETRY_NOTE}The page says hello.`);
  await open.pop()!.close();

  assert.deepEqual(await reloadedTranscript(agentDir, cwd, sessionId), [
    "user_message_chunk:What does the page say?",
    "agent_message_chunk:The page says hello.",
  ]);
});

/** Shared Usher directories, removed after the test. */
function sharedDirs() {
  const shared = { agentDir: tempDir("retry-home"), cwd: tempDir("retry-cwd") };
  dirs.push(shared.agentDir, shared.cwd);
  return shared;
}

/** What a restarted Usher replays of `sessionId`: `<kind>:<text>` per chunk, other updates by kind. */
async function reloadedTranscript(agentDir: string, cwd: string, sessionId: string): Promise<string[]> {
  const reloaded = await usher({ retry: QUICK_RETRY, agentDir, cwd });
  await reloaded.loadSession(sessionId);
  return reloaded
    .updatesFor(sessionId)
    .map((u) =>
      (u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk") && u.content.type === "text"
        ? `${u.sessionUpdate}:${u.content.text}`
        : u.sessionUpdate,
    );
}

const CUT_SHOWN = ["user_message_chunk:What does the page say?", "agent_message_chunk:The page sa"];

test("a cut-off reply whose retry fails before any text is still replayed after a reload", async () => {
  const { agentDir, cwd } = sharedDirs();
  const h = await usher({ retry: { maxRetries: 1, baseDelayMs: 10 }, agentDir, cwd });
  const { sessionId } = await h.newSession();
  h.faux.setResponses([failed("stream ended before message_stop", "The page sa"), failed("503 Service Unavailable")]);

  await assert.rejects(h.prompt(sessionId, "What does the page say?"), /503 Service Unavailable/);
  await open.pop()!.close();

  assert.deepEqual(await reloadedTranscript(agentDir, cwd, sessionId), CUT_SHOWN);
});

test("a cut-off reply whose retried request is cancelled before any text is still replayed after a reload", async () => {
  const { agentDir, cwd } = sharedDirs();
  const h = await usher({ retry: QUICK_RETRY, agentDir, cwd });
  const { sessionId } = await h.newSession();
  let retryAsked = false;
  h.faux.setResponses([
    failed("stream ended before message_stop", "The page sa"),
    // The retried request answers only once it is aborted, as a provider does when its request is cancelled.
    (_context, options) => {
      retryAsked = true;
      return new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("Too late."))));
    },
  ]);

  const prompt = h.prompt(sessionId, "What does the page say?");
  await waitUntil("the retried request", () => retryAsked);
  await h.cancel(sessionId);
  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
  await open.pop()!.close();

  assert.deepEqual(await reloadedTranscript(agentDir, cwd, sessionId), CUT_SHOWN);
});

test("a cut-off reply whose second attempt failed before any text is still replayed when the second wait is cancelled", async () => {
  const { agentDir, cwd } = sharedDirs();
  // Waits of 2 s then 4 s: the cancel lands in the second.
  const h = await usher({ retry: { maxRetries: 2, baseDelayMs: 2000 }, agentDir, cwd });
  const { sessionId } = await h.newSession();
  h.faux.setResponses([failed("stream ended before message_stop", "The page sa"), failed("503 Service Unavailable")]);

  const prompt = h.prompt(sessionId, "What does the page say?");
  // Pi edits each failed attempt out of the context just before its wait.
  await waitUntil("the second retry wait", () => h.sessionEntries(sessionId).filter((e) => e.type === "context_edit").length === 2);
  await h.cancel(sessionId);
  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
  assert.equal(h.faux.state.callCount, 2);
  await open.pop()!.close();

  assert.deepEqual(await reloadedTranscript(agentDir, cwd, sessionId), CUT_SHOWN);
});
