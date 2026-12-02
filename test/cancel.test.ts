import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import {
  closed,
  fakeMcpServer,
  fauxAssistantMessage,
  fauxToolCall,
  startHarness,
  waitUntil,
  watchChildren,
  within,
  type Harness,
  type PermissionAnswer,
} from "./harness.ts";

watchChildren();

let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** How long a cancelled prompt may take to resolve. A blocked tool or open request would take forever. */
const PROMPTLY_MS = 5000;

/** The text of the agent message chunks among `updates`. */
function messageText(updates: acp.SessionUpdate[]): string {
  return updates
    .map((u) => (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? u.content.text : ""))
    .join("");
}

/**
 * Prompt, run `whenResolved` the moment the response arrives (so the test can note what the
 * client had received by then), and give the response.
 */
function promptNoting(sessionId: string, text: string, whenResolved: () => void): Promise<acp.PromptResponse> {
  return h.prompt(sessionId, text).then((response) => {
    whenResolved();
    return response;
  });
}

/** The client-visible events of one tool call, as `<kind>:<status>` (see Harness.events). */
function eventsOf(id: string, events = h.events): string[] {
  return events.filter((e) => e.endsWith(`:${id}`) || e.includes(`:${id}:`)).map((e) => e.replace(`:${id}`, ""));
}

type Message = { role: string; content?: unknown; stopReason?: string; toolCallId?: string; isError?: boolean };

/**
 * Assert the messages a model request carried are well-formed: every tool call of a completed
 * assistant message has its tool result before the next assistant or user message. Aborted
 * assistant messages are exempt: providers drop them before the request (pi-ai's
 * transformMessages).
 */
function assertWellFormed(messages: readonly Message[]): void {
  let open: string[] = [];
  for (const m of messages) {
    if (m.role === "assistant" || m.role === "user") {
      assert.deepEqual(open, [], `tool calls without a result before a ${m.role} message`);
    }
    if (m.role === "assistant" && m.stopReason !== "aborted" && m.stopReason !== "error" && Array.isArray(m.content)) {
      open = m.content.filter((b: { type: string }) => b.type === "toolCall").map((b: { id: string }) => b.id);
    }
    if (m.role === "toolResult") open = open.filter((id) => id !== m.toolCallId);
  }
  assert.deepEqual(open, [], "tool calls without a result at the end");
}

test("session/cancel during model output stops the stream and resolves the prompt as cancelled", async () => {
  // About 500 tokens at 20 tokens per second: the reply would stream for some 25 s.
  h = await startHarness({ tokensPerSecond: 20 });
  const { sessionId } = await h.newSession();
  const longReply = "Reading the page carefully. ".repeat(70);
  h.faux.setResponses([fauxAssistantMessage(longReply)]);
  let updatesAtResponse = -1;

  const prompt = promptNoting(sessionId, "Summarise the page", () => (updatesAtResponse = h.updates.length));
  await waitUntil("the first message chunk", () => h.updatesFor(sessionId, "agent_message_chunk").length > 0);
  await h.cancel(sessionId);

  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
  const streamed = messageText(h.updatesFor(sessionId));
  assert.ok(streamed.length > 0 && streamed.length < longReply.length, "the stream stopped part way");
  assert.ok(longReply.startsWith(streamed));

  h.faux.setResponses([fauxAssistantMessage("Hello again.")]);
  assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");
  const later = h.updates.slice(updatesAtResponse).map((n) => n.update);
  assert.equal(messageText(later), "Hello again.", "nothing of the cancelled turn arrived after its response");
});

test("session/cancel during a running MCP tool call ends the turn as cancelled without waiting for the tool", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  await h.agent.request("session/set_mode", { sessionId, modeId: "auto" });
  let modelAskedAgain = false;
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__hold", {}, { id: "call_h" })], { stopReason: "toolUse" }),
    () => {
      modelAskedAgain = true;
      return fauxAssistantMessage("This turn should have ended.");
    },
  ]);
  let eventsAtResponse = -1;

  const prompt = promptNoting(sessionId, "Wait for the page", () => (eventsAtResponse = h.events.length));
  await waitUntil("the hold tool to start", () => server.calls().length === 1);
  await h.cancel(sessionId);

  // The tool never finishes on its own, so a resolved prompt did not wait for it.
  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
  assert.deepEqual(eventsOf("call_h"), ["tool_call:pending", "tool_call_update:in_progress", "tool_call_update:failed"]);
  assert.equal(modelAskedAgain, false, "the turn did not go on after the cancel");
  await waitUntil("the MCP request to be cancelled", () => server.cancellations().length === 1);
  assert.equal(server.holdsAnswered(), 0);

  let nextRequest: Message[] = [];
  h.faux.setResponses([
    (context) => {
      nextRequest = context.messages as Message[];
      return fauxAssistantMessage("Hello again.");
    },
  ]);
  assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");
  assert.deepEqual(eventsOf("call_h", h.events.slice(eventsAtResponse)), [], "no update for the cancelled call after the response");
  assertWellFormed(nextRequest);
  const result = nextRequest.find((m) => m.role === "toolResult" && m.toolCallId === "call_h");
  assert.equal(result?.isError, true, "the model sees the cancelled call as failed");

  // The server is still blocked in the cancelled call; closing the connection stops it anyway.
  const pids = server.starts().map((s) => s.pid);
  await h.close();
  await closed(pids);
});

test("a late result of an MCP call cancelled with its turn reaches neither the client nor the next turn", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  await h.agent.request("session/set_mode", { sessionId, modeId: "auto" });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("mcp__fake__hold", {}, { id: "call_late" })], { stopReason: "toolUse" })]);
  const prompt = h.prompt(sessionId, "Wait for the page");
  await waitUntil("the hold tool to start", () => server.calls().length === 1);
  await h.cancel(sessionId);
  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
  const eventsAfterCancel = h.events.length;

  server.releaseHolds();
  await waitUntil("the held call to send its late result", () => server.holdsAnswered() === 1);
  let nextRequest: Message[] = [];
  h.faux.setResponses([
    (context) => {
      nextRequest = context.messages as Message[];
      return fauxAssistantMessage("Hello again.");
    },
  ]);

  assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");
  assert.deepEqual(eventsOf("call_late", h.events.slice(eventsAfterCancel)), []);
  assert.doesNotMatch(JSON.stringify(nextRequest), /Held call released/);
  assertWellFormed(nextRequest);
});

test("session/cancel at the second call of a model message also keeps the first, allowed call from running", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.answerPermissions("allow", async (): Promise<PermissionAnswer> => {
    await h.cancel(sessionId);
    return new Promise<PermissionAnswer>(() => undefined);
  });
  h.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("mcp__fake__click", { selector: "#a" }, { id: "call_a" }),
        fauxToolCall("mcp__fake__click", { selector: "#b" }, { id: "call_b" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("This turn should have ended."),
  ]);

  assert.equal((await within("the cancelled prompt", h.prompt(sessionId, "Click two things"), PROMPTLY_MS)).stopReason, "cancelled");

  assert.deepEqual(server.calls(), []);
  assert.equal(eventsOf("call_a").at(-1), "tool_call_update:failed");
  assert.equal(eventsOf("call_b").at(-1), "tool_call_update:failed");
});

test("a second session/prompt during a running turn fails and leaves the running turn cancellable", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  await h.agent.request("session/set_mode", { sessionId, modeId: "auto" });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("mcp__fake__hold", {}, { id: "call_1" })], { stopReason: "toolUse" })]);
  const first = h.prompt(sessionId, "Wait for the page");
  await waitUntil("the hold tool to start", () => server.calls().length === 1);

  await assert.rejects(h.prompt(sessionId, "And another thing"));
  await h.cancel(sessionId);

  assert.equal((await within("the cancelled prompt", first, PROMPTLY_MS)).stopReason, "cancelled");
});

test("session/cancel right behind session/prompt ends that turn as cancelled before the model is asked", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  await h.agent.request("session/set_mode", { sessionId, modeId: "auto" });
  let modelAsked = false;
  h.faux.setResponses([
    () => {
      modelAsked = true;
      return fauxAssistantMessage([fauxToolCall("mcp__fake__navigate", { url: "https://example.com" }, { id: "call_n" })], {
        stopReason: "toolUse",
      });
    },
  ]);
  const updatesBefore = h.updates.length;

  const prompt = h.prompt(sessionId, "Open example.com");
  await h.cancel(sessionId);

  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
  assert.equal(modelAsked, false, "the model was not asked");
  assert.deepEqual(server.calls(), []);
  assert.deepEqual(h.updates.slice(updatesBefore), [], "the cancelled turn sent no update");

  h.faux.setResponses([fauxAssistantMessage("Hello again.")]);
  assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");
});

test("session/cancel while the turn's Sign-in read waits (on Pi's auth-file lock) ends the turn as cancelled at once", async () => {
  let reading = false;
  // A read that settles only when its signal aborts, as one waiting on a lock another holder keeps.
  h = await startHarness({
    refusedSignIns: (options) =>
      new Promise((_, reject) => {
        reading = true;
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
      }),
  });
  const { sessionId } = await h.newSession();

  const prompt = h.prompt(sessionId, "Hello");
  await waitUntil("the Sign-in read to start", () => reading);
  await h.cancel(sessionId);

  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
});

for (const models of ["default", "none"] as const) {
  // With a model given (default), the read is the session's model offer; with none, the default model's.
  test(`cancelling a session/new while its Sign-in read waits ends it at once (models: ${models})`, async () => {
    let reading = false;
    h = await startHarness({
      models,
      // Once the runtime is up, every read of usable models settles only when its signal aborts, as
      // one waiting on Pi's auth-file lock that another holder keeps.
      modelRuntime: async (runtime) => {
        runtime.getAvailable = (_providerId, options) =>
          new Promise((_, reject) => {
            reading = true;
            options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
          });
        return runtime;
      },
    });
    await h.initialize();
    const cancel = new AbortController();
    const started = h.agent.request("session/new", { cwd: h.cwd, mcpServers: [] }, { cancellationSignal: cancel.signal });
    started.catch(() => undefined);
    await waitUntil("the Sign-in read to start", () => reading);
    cancel.abort();

    await within("the cancelled session/new", assert.rejects(started), PROMPTLY_MS);
  });
}

test("session/cancel with no turn running, for an unknown session, or after a turn ended answers nothing and does not cancel the next turn", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();

  await h.cancel(sessionId);
  await h.cancel("no-such-session");
  h.faux.setResponses([fauxAssistantMessage("One.")]);
  assert.equal((await h.prompt(sessionId, "One")).stopReason, "end_turn");
  await h.cancel(sessionId);
  h.faux.setResponses([fauxAssistantMessage("Two.")]);
  assert.equal((await h.prompt(sessionId, "Two")).stopReason, "end_turn");

  assert.equal(messageText(h.updatesFor(sessionId)), "One.Two.");
  const written = h
    .agentOutput()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    written.filter((m) => "error" in m),
    [],
    "no error reached the client",
  );
});

// Hallpass answers its open permission cards `cancelled` and then sends session/cancel; other
// clients may send the notification first and answer later, or never answer.
const permissionCancelOrders: {
  order: string;
  answer: (sessionId: string) => PermissionAnswer | Promise<PermissionAnswer>;
  /** Send session/cancel once the cancelled prompt has resolved, before the next prompt. */
  cancelAfterResponse?: true;
}[] = [
  {
    // The cancelled answer alone ends the turn; in memory the turn ends before the client's next
    // write, so the notification arrives after the prompt response. It must not touch the next turn.
    order: "the client answers cancelled, then sends session/cancel",
    answer: () => "cancelled",
    cancelAfterResponse: true,
  },
  {
    order: "the client sends session/cancel, then answers cancelled",
    answer: async (sessionId): Promise<PermissionAnswer> => {
      await h.cancel(sessionId);
      return "cancelled";
    },
  },
  {
    order: "the client sends session/cancel and never answers",
    answer: async (sessionId): Promise<PermissionAnswer> => {
      await h.cancel(sessionId);
      return new Promise<PermissionAnswer>(() => undefined);
    },
  },
  {
    order: "the client sends session/cancel, then answers allow",
    answer: async (sessionId): Promise<PermissionAnswer> => {
      await h.cancel(sessionId);
      return "allow";
    },
  },
];

for (const { order, answer, cancelAfterResponse } of permissionCancelOrders) {
  test(`cancel while a permission request is open (${order}) runs no tool and ends the turn as cancelled`, async () => {
    h = await startHarness();
    const server = fakeMcpServer();
    const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
    h.answerPermissions(() => answer(sessionId));
    let modelAskedAgain = false;
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_p" })], { stopReason: "toolUse" }),
      () => {
        modelAskedAgain = true;
        return fauxAssistantMessage("This turn should have ended.");
      },
    ]);
    let eventsAtResponse = -1;

    const prompt = promptNoting(sessionId, "Buy it", () => (eventsAtResponse = h.events.length));

    assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
    assert.equal(h.permissionRequests.length, 1);
    assert.deepEqual(server.calls(), [], "the tool did not run");
    assert.deepEqual(eventsOf("call_p"), ["tool_call:pending", "permission", "tool_call_update:failed"]);
    assert.equal(modelAskedAgain, false, "the turn did not go on after the cancel");
    if (cancelAfterResponse) await h.cancel(sessionId);

    h.faux.setResponses([fauxAssistantMessage("Hello again.")]);
    assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");
    assert.deepEqual(eventsOf("call_p", h.events.slice(eventsAtResponse)), [], "no update for the cancelled call after the response");
    assert.deepEqual(server.calls(), [], "the tool did not run later either");
  });
}
