import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fakeMcpServer, fauxAssistantMessage, fauxToolCall, startHarness, type Harness, type PermissionAnswer } from "./harness.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

test("session/set_mode with a known id answers {} and emits current_mode_update with exactly that id", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();

  assert.deepEqual(await h.agent.request("session/set_mode", { sessionId, modeId: "auto" }), {});

  assert.deepEqual(h.updatesFor(sessionId, "current_mode_update"), [{ sessionUpdate: "current_mode_update", currentModeId: "auto" }]);
});

test("session/set_mode with an unknown id is invalid params and changes nothing", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();

  await assert.rejects(h.agent.request("session/set_mode", { sessionId, modeId: "yolo" }), (error: any) => error.code === -32602);

  assert.deepEqual(h.updatesFor(sessionId, "current_mode_update"), []);
});

test("session/set_mode for an unknown session is -32002", async () => {
  h = await startHarness();
  await h.initialize();

  await assert.rejects(
    h.agent.request("session/set_mode", { sessionId: "no-such-session", modeId: "auto" }),
    (error: any) => error.code === -32002 && /Session not found: no-such-session/.test(error.message),
  );
});

/** A model turn that calls one tool, then answers `reply`. */
function oneToolTurn(name: string, args: Parameters<typeof fauxToolCall>[1], id: string, reply = "Done.") {
  return [fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" }), fauxAssistantMessage(reply)];
}

test("in mode default a tool call asks after its announcement and before it runs, and allow_once runs it", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  let callsWhenAsked: unknown[] | undefined;
  h.answerPermissions(() => {
    callsWhenAsked = server.calls();
    return "allow";
  });
  h.faux.setResponses(oneToolTurn("mcp__fake__navigate", { url: "https://example.com" }, "call_1"));

  assert.equal((await h.prompt(sessionId, "Open example.com")).stopReason, "end_turn");

  assert.deepEqual(callsWhenAsked, [], "the tool had not run when permission was asked");
  assert.deepEqual(server.calls(), [{ tool: "navigate", arguments: { url: "https://example.com" } }]);
  assert.deepEqual(
    h.events.filter((e) => e.includes("call_1")),
    ["tool_call:call_1:pending", "permission:call_1", "tool_call_update:call_1:in_progress", "tool_call_update:call_1:completed"],
  );
  assert.equal(h.permissionRequests.length, 1);
  const [request] = h.permissionRequests;
  assert.equal(request.sessionId, sessionId);
  const announced = h.updatesFor(sessionId, "tool_call")[0];
  assert.ok(announced.sessionUpdate === "tool_call");
  assert.deepEqual(request.toolCall, {
    toolCallId: announced.toolCallId,
    title: announced.title,
    kind: announced.kind,
    rawInput: announced.rawInput,
  });
  assert.deepEqual(request.toolCall, {
    toolCallId: "call_1",
    title: "fake - navigate (MCP)",
    kind: "other",
    rawInput: { url: "https://example.com" },
  });
  assert.deepEqual(
    request.options.map((o) => o.kind),
    ["allow_once", "reject_once"],
  );
  assert.equal(new Set(request.options.map((o) => o.optionId)).size, 2);
});

/** The client-visible events of one tool call, as `<kind>:<status>` (see Harness.events). */
function eventsOf(id: string): string[] {
  return h.events.filter((e) => e.endsWith(`:${id}`) || e.includes(`:${id}:`)).map((e) => e.replace(`:${id}`, ""));
}

function replyText(sessionId: string): string {
  return h
    .updatesFor(sessionId, "agent_message_chunk")
    .map((u) => (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? u.content.text : ""))
    .join("");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await sleep(20);
  }
}

type ToolResultMessage = { role: string; toolCallId?: string; isError?: boolean; content?: unknown };

test("reject_once does not run the tool, the model is told the user refused, the call is failed, and the turn continues", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.answerPermissions("reject");
  let toolResult: ToolResultMessage | undefined;
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_r" })], { stopReason: "toolUse" }),
    (context) => {
      toolResult = context.messages.at(-1) as ToolResultMessage;
      return fauxAssistantMessage("I did not click it.");
    },
  ]);

  assert.equal((await h.prompt(sessionId, "Buy it")).stopReason, "end_turn");

  assert.deepEqual(server.calls(), []);
  assert.equal(toolResult?.role, "toolResult");
  assert.equal(toolResult?.isError, true);
  assert.match(JSON.stringify(toolResult?.content), /user refused/);
  assert.deepEqual(eventsOf("call_r"), ["tool_call:pending", "permission", "tool_call_update:failed"]);
  assert.equal(replyText(sessionId), "I did not click it.");
});

test("a cancelled outcome does not run the tool and ends the turn as cancelled, and the session stays usable", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.answerPermissions("cancelled");
  let modelAskedAgain = false;
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_c" })], { stopReason: "toolUse" }),
    () => {
      modelAskedAgain = true;
      return fauxAssistantMessage("This turn should have ended.");
    },
  ]);

  assert.equal((await h.prompt(sessionId, "Buy it")).stopReason, "cancelled");

  assert.deepEqual(server.calls(), []);
  assert.equal(modelAskedAgain, false, "the turn did not go on after the cancel");
  assert.deepEqual(eventsOf("call_c"), ["tool_call:pending", "permission", "tool_call_update:failed"]);

  h.faux.setResponses([fauxAssistantMessage("Hello again.")]);
  assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");
});

// Fail closed: every answer that is not the allow option leaves the tool unrun.
for (const [label, answer] of [
  ["a JSON-RPC error", { error: { code: -32603, message: "the panel crashed" } }],
  ["an unknown option id", { optionId: "allow_once" }],
  ["a selected outcome with no option id", { result: { outcome: { outcome: "selected" } } }],
  ["an unknown outcome", { result: { outcome: { outcome: "approved", optionId: "allow" } } }],
  ["a null answer", { result: null }],
] as const) {
  test(`${label} as the permission answer does not run the tool, and the turn continues`, async () => {
    h = await startHarness();
    const server = fakeMcpServer();
    const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
    h.answerPermissions(answer);
    let toolResult: ToolResultMessage | undefined;
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_x" })], { stopReason: "toolUse" }),
      (context) => {
        toolResult = context.messages.at(-1) as ToolResultMessage;
        return fauxAssistantMessage("I could not get permission.");
      },
    ]);

    assert.equal((await h.prompt(sessionId, "Buy it")).stopReason, "end_turn");

    assert.deepEqual(server.calls(), []);
    assert.equal(h.permissionRequests.length, 1);
    assert.equal(toolResult?.isError, true);
    assert.match(JSON.stringify(toolResult?.content), /did not run/);
    assert.deepEqual(eventsOf("call_x"), ["tool_call:pending", "permission", "tool_call_update:failed"]);
  });
}

test("a connection that closes while permission is asked runs nothing", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.answerPermissions({ close: true });
  h.faux.setResponses(oneToolTurn("mcp__fake__click", { selector: "#buy" }, "call_k"));

  await assert.rejects(h.prompt(sessionId, "Buy it"));
  await h.close();

  assert.equal(h.permissionRequests.length, 1);
  assert.deepEqual(server.calls(), []);
});

test("Usher waits for a late answer with no timeout, and the tool runs only after it", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.answerPermissions({ delayMs: 1500, answer: "allow" });
  h.faux.setResponses(oneToolTurn("mcp__fake__navigate", { url: "https://example.com" }, "call_d"));

  const prompt = h.prompt(sessionId, "Open example.com");
  await waitFor(() => h.permissionRequests.length === 1);
  await sleep(1000);
  assert.deepEqual(server.calls(), [], "nothing ran while the answer was pending");

  assert.equal((await prompt).stopReason, "end_turn");
  assert.deepEqual(server.calls(), [{ tool: "navigate", arguments: { url: "https://example.com" } }]);
});

test("in mode auto no tool call asks, and the tool runs", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  await h.agent.request("session/set_mode", { sessionId, modeId: "auto" });
  h.faux.setResponses(oneToolTurn("mcp__fake__navigate", { url: "https://example.com" }, "call_a"));

  assert.equal((await h.prompt(sessionId, "Open example.com")).stopReason, "end_turn");

  assert.deepEqual(h.permissionRequests, []);
  assert.deepEqual(server.calls(), [{ tool: "navigate", arguments: { url: "https://example.com" } }]);
  assert.deepEqual(eventsOf("call_a"), ["tool_call:pending", "tool_call_update:in_progress", "tool_call_update:completed"]);
});

test("a switch to auto between two tool calls of one turn takes effect on the second call", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.answerPermissions(async (): Promise<PermissionAnswer> => {
    await h.agent.request("session/set_mode", { sessionId, modeId: "auto" });
    return "allow";
  });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__navigate", { url: "https://a.example" }, { id: "call_1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#next" }, { id: "call_2" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
  ]);

  assert.equal((await h.prompt(sessionId, "Go")).stopReason, "end_turn");

  assert.deepEqual(
    h.permissionRequests.map((r) => r.toolCall.toolCallId),
    ["call_1"],
  );
  assert.deepEqual(
    server.calls().map((c) => c.tool),
    ["navigate", "click"],
  );
});

test("a switch to default between two tool calls of one turn makes the second call ask", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  await h.agent.request("session/set_mode", { sessionId, modeId: "auto" });
  h.answerPermissions("reject");
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__navigate", { url: "https://a.example" }, { id: "call_1" })], { stopReason: "toolUse" }),
    async () => {
      await h.agent.request("session/set_mode", { sessionId, modeId: "default" });
      return fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_2" })], { stopReason: "toolUse" });
    },
    fauxAssistantMessage("Done."),
  ]);

  assert.equal((await h.prompt(sessionId, "Go")).stopReason, "end_turn");

  assert.deepEqual(
    h.permissionRequests.map((r) => r.toolCall.toolCallId),
    ["call_2"],
  );
  assert.deepEqual(
    server.calls().map((c) => c.tool),
    ["navigate"],
  );
});

test("several tool calls in one model message are asked one at a time, each for itself", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  const openWhenAnswering: number[] = [];
  /** Answers after a pause, noting how many requests had arrived by then. */
  const after = (answer: "allow" | "reject") => async (): Promise<PermissionAnswer> => {
    await sleep(300);
    openWhenAnswering.push(h.permissionRequests.length);
    return answer;
  };
  h.answerPermissions(after("reject"), after("allow"), after("reject"));
  h.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("mcp__fake__click", { selector: "#a" }, { id: "call_a" }),
        fauxToolCall("mcp__fake__click", { selector: "#b" }, { id: "call_b" }),
        fauxToolCall("mcp__fake__click", { selector: "#c" }, { id: "call_c" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done."),
  ]);

  assert.equal((await h.prompt(sessionId, "Click three things")).stopReason, "end_turn");

  assert.deepEqual(openWhenAnswering, [1, 2, 3], "each request waited for the previous answer");
  assert.deepEqual(
    h.permissionRequests.map((r) => [r.toolCall.toolCallId, r.toolCall.rawInput]),
    [
      ["call_a", { selector: "#a" }],
      ["call_b", { selector: "#b" }],
      ["call_c", { selector: "#c" }],
    ],
  );
  assert.deepEqual(server.calls(), [{ tool: "click", arguments: { selector: "#b" } }]);
  assert.equal(eventsOf("call_a").at(-1), "tool_call_update:failed");
  assert.equal(eventsOf("call_b").at(-1), "tool_call_update:completed");
  assert.equal(eventsOf("call_c").at(-1), "tool_call_update:failed");
});

test("a cancelled answer for a later call in a message also keeps an earlier allowed call from running", async () => {
  h = await startHarness();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.answerPermissions("allow", "cancelled");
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

  assert.equal((await h.prompt(sessionId, "Click two things")).stopReason, "cancelled");

  assert.deepEqual(server.calls(), []);
});

test("Hallpass's sequence: session/new, at once set_mode default, then a prompt with an allowed and a rejected call", async () => {
  h = await startHarness();
  const server = fakeMcpServer({ name: "hallpass" });
  await h.initialize();
  const { sessionId } = await h.agent.request("session/new", { cwd: h.cwd, mcpServers: [server.entry] });
  assert.deepEqual(await h.agent.request("session/set_mode", { sessionId, modeId: "default" }), {});
  h.answerPermissions("allow", "reject");
  h.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("mcp__hallpass__navigate", { url: "https://example.com" }, { id: "call_nav" }),
        fauxToolCall("mcp__hallpass__click", { selector: "#delete" }, { id: "call_del" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Opened the page; you refused the delete click."),
  ]);

  assert.equal((await h.prompt(sessionId, "Open the page and delete the item")).stopReason, "end_turn");

  assert.deepEqual(server.calls(), [{ tool: "navigate", arguments: { url: "https://example.com" } }]);
  assert.deepEqual(
    h.permissionRequests.map((r) => [r.toolCall.toolCallId, r.toolCall.title]),
    [
      ["call_nav", "hallpass - navigate (MCP)"],
      ["call_del", "hallpass - click (MCP)"],
    ],
  );
  assert.deepEqual(eventsOf("call_nav"), ["tool_call:pending", "permission", "tool_call_update:in_progress", "tool_call_update:completed"]);
  assert.deepEqual(eventsOf("call_del"), ["tool_call:pending", "permission", "tool_call_update:failed"]);
  // Usher never changes mode on its own: the one current_mode_update answers the set_mode.
  assert.deepEqual(h.updatesFor(sessionId, "current_mode_update"), [{ sessionUpdate: "current_mode_update", currentModeId: "default" }]);
});
