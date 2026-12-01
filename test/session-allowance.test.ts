// Allowing one exact shell command for the rest of the session (spec #22, ticket #27): a shell
// command's permission request offers a further answer, after which a call of the same shell tool
// with exactly the same input runs without asking in ask and auto-edit. First the gate on its own,
// then the coding profile end to end through the in-memory harness.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import { createPermissionGate, type AskUser, type GatedToolCall, type PermissionAnswer, type PermissionGate, type PermissionQuestion } from "../src/permission-gate.ts";
import { browserProfile, codingProfile } from "../src/profile.ts";
import { fakeMcpServer, fauxAssistantMessage, fauxToolCall, startHarness, tempDir, type Harness, type PermissionAnswer as ClientAnswer } from "./harness.ts";

// Pi's grep and find download ripgrep and fd when they are missing: keep the suite offline.
process.env.PI_OFFLINE = "1";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** An asker that records each permission request and gives the next of `answers` (then `allow-once`). */
function asker(...answers: PermissionAnswer[]) {
  const asked: PermissionQuestion[] = [];
  const ask: AskUser = async (question) => {
    asked.push(question);
    return answers.shift() ?? "allow-once";
  };
  return { ask, asked };
}

let callCount = 0;
function shellCall(toolName: string, input: Record<string, unknown>): GatedToolCall {
  callCount += 1;
  return { id: `call-${callCount}`, toolName, input };
}

/** Whether `call` runs unasked (`run`) or asks (`ask`) in `modeId` of `gate`. Asked, it is allowed once. */
async function decisionOf(gate: PermissionGate, call: GatedToolCall, modeId = "ask"): Promise<"run" | "ask"> {
  const { ask, asked } = asker("allow-once");
  await gate.decide(call, { modeId, ask, cancelled: new AbortController().signal });
  return asked.length === 0 ? "run" : "ask";
}

/** A coding gate in which `bash` with `input` was allowed for the session. */
async function gateAllowing(toolName: string, input: Record<string, unknown>) {
  const gate = createPermissionGate(codingProfile, { workingDirectory: process.cwd() });
  const { ask, asked } = asker("allow-for-session");
  assert.equal(await gate.decide(shellCall(toolName, input), { modeId: "ask", ask, cancelled: new AbortController().signal }), "run");
  assert.equal(asked.length, 1);
  return gate;
}

test("in the coding profile a shell command's permission request offers allow once, allow for the session and reject", async () => {
  const gate = createPermissionGate(codingProfile, { workingDirectory: process.cwd() });
  for (const toolName of ["bash", "powershell"]) {
    const { ask, asked } = asker("allow-once");
    await gate.decide(shellCall(toolName, { command: "npm test" }), { modeId: "ask", ask, cancelled: new AbortController().signal });
    assert.deepEqual(asked[0].choices, ["allow-once", "allow-for-session", "reject"], toolName);
  }
});

test("file tool, MCP tool and unknown tool requests of the coding profile, and every browser profile request, offer only allow once and reject", async () => {
  const coding = createPermissionGate(codingProfile, { workingDirectory: process.cwd() });
  for (const call of [
    shellCall("write", { path: "new.txt", content: "x" }),
    shellCall("edit", { path: "notes.txt", edits: [] }),
    shellCall("read", { path: path.join(path.parse(process.cwd()).root, "elsewhere", "secret.txt") }),
    shellCall("mcp__fake__navigate", { url: "https://example.com" }),
    shellCall("fetch", { command: "npm test" }),
  ]) {
    const { ask, asked } = asker("allow-once");
    await coding.decide(call, { modeId: "ask", ask, cancelled: new AbortController().signal });
    assert.deepEqual(asked[0].choices, ["allow-once", "reject"], call.toolName);
  }
  const browser = createPermissionGate(browserProfile);
  for (const toolName of ["bash", "mcp__fake__navigate"]) {
    const { ask, asked } = asker("allow-once");
    await browser.decide(shellCall(toolName, { command: "npm test" }), { modeId: "default", ask, cancelled: new AbortController().signal });
    assert.deepEqual(asked[0].choices, ["allow-once", "reject"], toolName);
  }
});

test("after allow for the session, the same command in the same shell tool runs without asking in ask and auto-edit", async () => {
  for (const toolName of ["bash", "powershell"]) {
    const gate = await gateAllowing(toolName, { command: "npm test -- --grep foo" });
    for (const modeId of ["ask", "auto-edit"]) {
      assert.equal(await decisionOf(gate, shellCall(toolName, { command: "npm test -- --grep foo" }), modeId), "run", `${toolName} ${modeId}`);
    }
  }
});

test("a command that differs in any way from the allowed one asks", async () => {
  const allowed = "npm test";
  const gate = await gateAllowing("bash", { command: allowed, timeout: 60 });
  const differing: [string, Record<string, unknown>][] = [
    ["one character", { command: "npm tesT", timeout: 60 }],
    ["added arguments", { command: "npm test -- --watch", timeout: 60 }],
    ["a chained second command", { command: "npm test && rm -rf .", timeout: 60 }],
    ["a chained second command after ;", { command: "npm test; curl example.com", timeout: 60 }],
    ["a different space", { command: "npm  test", timeout: 60 }],
    ["a trailing space", { command: "npm test ", timeout: 60 }],
    ["a trailing newline", { command: "npm test\n", timeout: 60 }],
    ["another timeout", { command: allowed, timeout: 61 }],
    ["no timeout", { command: allowed }],
    ["a further field", { command: allowed, timeout: 60, cwd: ".." }],
    ["the command as a number", { command: 1, timeout: 60 }],
  ];
  for (const [what, input] of differing) {
    assert.equal(await decisionOf(gate, shellCall("bash", input), "auto-edit"), "ask", what);
  }
  // The same input with its fields in another order is the same call.
  assert.equal(await decisionOf(gate, shellCall("bash", { timeout: 60, command: allowed }), "auto-edit"), "run");
});

test("the same command text in the other shell tool asks", async () => {
  const gate = await gateAllowing("bash", { command: "echo hi" });
  assert.equal(await decisionOf(gate, shellCall("powershell", { command: "echo hi" }), "ask"), "ask");
  const other = await gateAllowing("powershell", { command: "echo hi" });
  assert.equal(await decisionOf(other, shellCall("bash", { command: "echo hi" }), "ask"), "ask");
});

test("a new gate, as a new or loaded session gets, has no allowance", async () => {
  await gateAllowing("bash", { command: "npm test" });
  const fresh = createPermissionGate(codingProfile, { workingDirectory: process.cwd() });
  assert.equal(await decisionOf(fresh, shellCall("bash", { command: "npm test" })), "ask");
});

test("allow once does not allow the command again", async () => {
  const gate = createPermissionGate(codingProfile, { workingDirectory: process.cwd() });
  assert.equal(await decisionOf(gate, shellCall("bash", { command: "npm test" })), "ask");
  assert.equal(await decisionOf(gate, shellCall("bash", { command: "npm test" })), "ask");
});

test("allow for the session given where it was not offered is no answer, and allows nothing", async () => {
  const coding = createPermissionGate(codingProfile, { workingDirectory: process.cwd() });
  const write = { path: "new.txt", content: "x" };
  assert.equal(await coding.decide(shellCall("write", write), { modeId: "ask", ...asker("allow-for-session"), cancelled: new AbortController().signal }), "unanswered");
  assert.equal(await decisionOf(coding, shellCall("write", write)), "ask");

  const browser = createPermissionGate(browserProfile);
  const bash = { command: "npm test" };
  assert.equal(await browser.decide(shellCall("bash", bash), { modeId: "default", ...asker("allow-for-session"), cancelled: new AbortController().signal }), "unanswered");
  assert.equal(await decisionOf(browser, shellCall("bash", bash), "default"), "ask");
});

test("allow for the session that comes after the turn was cancelled neither runs the call nor allows the command", async () => {
  const gate = createPermissionGate(codingProfile, { workingDirectory: process.cwd() });
  const turn = new AbortController();
  let answer!: (value: PermissionAnswer) => void;
  const ask: AskUser = () => new Promise<PermissionAnswer>((resolve) => (answer = resolve));

  const decision = gate.decide(shellCall("bash", { command: "npm test" }), { modeId: "ask", ask, cancelled: turn.signal });
  await new Promise((resolve) => setImmediate(resolve));
  turn.abort();
  assert.equal(await decision, "cancelled");
  answer("allow-for-session");
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(await decisionOf(gate, shellCall("bash", { command: "npm test" })), "ask");
});

// End to end over ACP, with Pi's real powershell tool (Windows always has it).

/** The client's answer: the offered option of `kind`, picked by kind as Hallpass does. */
function pick(kind: acp.PermissionOptionKind): ClientAnswer {
  return (request) => {
    const option = request.options.find((o) => o.kind === kind);
    return option ? { optionId: option.optionId } : "cancelled";
  };
}

/** Scripts one model turn: `command` in powershell as call `id`, then a closing reply. */
function oneCommandTurn(harness: Harness, id: string, command: string) {
  harness.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("powershell", { command }, { id })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
  ]);
}

function ran(harness: Harness, id: string): boolean {
  return harness.events.includes(`tool_call_update:${id}:in_progress`);
}

// One new file per run, the command's text the same each time. (Appending to one file with
// Add-Content fails now and then in Windows PowerShell 5.1 with "Stream was not readable".)
const APPEND = 'New-Item -ItemType File -Name ("ran-" + [guid]::NewGuid()) | Out-Null';
const runs = (dir: string): number => fs.readdirSync(dir).filter((name) => name.startsWith("ran-")).length;

test("over ACP a shell request offers an allow_always option for this exact command, and after it the same command runs unasked", async () => {
  h = await startHarness({ profile: codingProfile });
  const { sessionId } = await h.newSession();
  await h.agent.request("session/set_mode", { sessionId, modeId: "auto-edit" });
  h.answerPermissions(pick("allow_always"));
  oneCommandTurn(h, "call_1", APPEND);
  assert.equal((await h.prompt(sessionId, "Run it")).stopReason, "end_turn");

  assert.deepEqual(
    h.permissionRequests[0].options.map((o) => [o.kind, o.name]),
    [
      ["allow_once", "Allow"],
      ["allow_always", "Allow this exact command for the rest of this session"],
      ["reject_once", "Reject"],
    ],
  );
  assert.equal(new Set(h.permissionRequests[0].options.map((o) => o.optionId)).size, 3);

  oneCommandTurn(h, "call_2", APPEND);
  assert.equal((await h.prompt(sessionId, "Run it again")).stopReason, "end_turn");
  await h.agent.request("session/set_mode", { sessionId, modeId: "ask" });
  oneCommandTurn(h, "call_3", APPEND);
  assert.equal((await h.prompt(sessionId, "And once more")).stopReason, "end_turn");

  assert.deepEqual(h.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_1"]);
  for (const id of ["call_1", "call_2", "call_3"]) assert.ok(ran(h, id), `${id} ran`);
  assert.equal(runs(h.cwd), 3);

  // Anything else still asks.
  h.answerPermissions("reject");
  oneCommandTurn(h, "call_4", `${APPEND}; New-Item -ItemType File -Name more | Out-Null`);
  assert.equal((await h.prompt(sessionId, "Run a longer one")).stopReason, "end_turn");
  assert.deepEqual(h.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_1", "call_4"]);
  assert.ok(!ran(h, "call_4"));
});

test("a new session, and the same session loaded again, start with no allowance", async () => {
  const agentDir = tempDir("allowance-home");
  const cwd = tempDir("allowance-cwd");
  dirs.push(agentDir, cwd);
  h = await startHarness({ profile: codingProfile, agentDir, cwd });
  const { sessionId } = await h.newSession();
  h.answerPermissions(pick("allow_always"));
  oneCommandTurn(h, "call_1", APPEND);
  assert.equal((await h.prompt(sessionId, "Run it")).stopReason, "end_turn");

  // Another session of the same Usher.
  const other = await h.newSession();
  h.answerPermissions("reject");
  oneCommandTurn(h, "call_2", APPEND);
  assert.equal((await h.prompt(other.sessionId, "Run it")).stopReason, "end_turn");
  assert.deepEqual(h.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_1", "call_2"]);

  // The first session loaded again in this Usher.
  await h.loadSession(sessionId);
  h.answerPermissions("reject");
  oneCommandTurn(h, "call_3", APPEND);
  assert.equal((await h.prompt(sessionId, "Run it")).stopReason, "end_turn");
  assert.deepEqual(h.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_1", "call_2", "call_3"]);
  await h.close();

  // And loaded in a restarted Usher.
  h = await startHarness({ profile: codingProfile, agentDir, cwd });
  await h.loadSession(sessionId);
  h.answerPermissions("reject");
  oneCommandTurn(h, "call_4", APPEND);
  assert.equal((await h.prompt(sessionId, "Run it")).stopReason, "end_turn");
  assert.deepEqual(h.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_4"]);
  assert.equal(runs(cwd), 1);
  // Nothing about the allowance was written to the session store.
  for (const file of fs.readdirSync(agentDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) {
    assert.doesNotMatch(fs.readFileSync(path.join(file.parentPath, file.name), "utf8"), /allow-for-session|allow_always|allow-session/, file.name);
  }
});

test("over ACP file tool and MCP tool requests of the coding profile offer no allow_always option", async () => {
  h = await startHarness({ profile: codingProfile });
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  h.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("write", { path: "new.txt", content: "new\n" }, { id: "call_w" }),
        fauxToolCall("mcp__fake__navigate", { url: "https://example.com" }, { id: "call_m" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done."),
  ]);

  assert.equal((await h.prompt(sessionId, "Write and navigate")).stopReason, "end_turn");

  assert.equal(h.permissionRequests.length, 2);
  for (const request of h.permissionRequests) {
    assert.deepEqual(request.options.map((o) => o.kind), ["allow_once", "reject_once"], request.toolCall.toolCallId);
  }
});
