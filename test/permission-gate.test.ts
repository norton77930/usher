// The permission gate on its own: which tool calls run, which ask, and what an answer leads to.
// The ACP path through the gate is covered end to end in permission.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { browserProfile, codingProfile } from "../src/profile.ts";
import { createPermissionGate, type AskUser, type PermissionAnswer, type PermissionQuestion } from "../src/permission-gate.ts";

const call = { id: "call-1", toolName: "navigate", input: { url: "https://example.com" } };

/** An asker that records each permission request and answers `answer`. */
function askerAnswering(answer: PermissionAnswer | Promise<PermissionAnswer>) {
  const asked: PermissionQuestion[] = [];
  const ask: AskUser = async (question) => {
    asked.push(question);
    return answer;
  };
  return { ask, asked };
}

test("in the browser profile's ask mode a tool call asks, offering allow once and reject", async () => {
  const gate = createPermissionGate(browserProfile);
  const { ask, asked } = askerAnswering("allow-once");

  assert.equal(await gate.decide(call, { modeId: "default", ask, cancelled: new AbortController().signal }), "run");

  assert.deepEqual(asked, [{ call, choices: ["allow-once", "reject"] }]);
});

test("in the browser profile's auto mode a tool call runs without asking", async () => {
  const gate = createPermissionGate(browserProfile);
  const { ask, asked } = askerAnswering("reject");

  assert.equal(await gate.decide(call, { modeId: "auto", ask, cancelled: new AbortController().signal }), "run");
  assert.deepEqual(asked, []);
});

test("a mode the profile does not list asks", async () => {
  const gate = createPermissionGate(browserProfile);
  const { ask, asked } = askerAnswering("reject");

  assert.equal(await gate.decide(call, { modeId: "yolo", ask, cancelled: new AbortController().signal }), "refused");
  assert.equal(asked.length, 1);
});

test("each answer becomes its decision", async () => {
  const gate = createPermissionGate(browserProfile);
  const cases: [PermissionAnswer, string][] = [
    ["allow-once", "run"],
    ["reject", "refused"],
    ["cancel", "cancelled"],
    ["unanswered", "unanswered"],
  ];
  for (const [answer, decision] of cases) {
    const { ask } = askerAnswering(answer);
    assert.equal(await gate.decide(call, { modeId: "default", ask, cancelled: new AbortController().signal }), decision, answer);
  }
});

test("a turn already cancelled decides cancelled without asking, in every mode", async () => {
  const gate = createPermissionGate(browserProfile);
  const turn = new AbortController();
  turn.abort();
  for (const modeId of ["default", "auto"]) {
    const { ask, asked } = askerAnswering("allow-once");
    assert.equal(await gate.decide(call, { modeId, ask, cancelled: turn.signal }), "cancelled");
    assert.deepEqual(asked, []);
  }
});

test("a cancel while the user is being asked decides cancelled at once, and a later allow does not let the call run", async () => {
  const gate = createPermissionGate(browserProfile);
  const turn = new AbortController();
  let answer!: (value: PermissionAnswer) => void;
  const { ask } = askerAnswering(new Promise<PermissionAnswer>((resolve) => (answer = resolve)));

  const decision = gate.decide(call, { modeId: "default", ask, cancelled: turn.signal });
  await new Promise((resolve) => setImmediate(resolve));
  turn.abort();

  assert.equal(await decision, "cancelled");
  answer("allow-once");
});

/** Whether `toolName` runs unasked in `modeId` of the coding profile (`run`), or asks (`ask`). */
async function codingDecision(toolName: string, modeId: string): Promise<"run" | "ask"> {
  const gate = createPermissionGate(codingProfile);
  const { ask, asked } = askerAnswering("allow-once");
  await gate.decide({ id: "call-1", toolName, input: {} }, { modeId, ask, cancelled: new AbortController().signal });
  return asked.length === 0 ? "run" : "ask";
}

test("in the coding profile each mode lets the tool kinds of the mode table run and asks for the rest", async () => {
  const tools = ["read", "grep", "find", "ls", "edit", "write", "bash", "powershell", "mcp__fake__navigate"];
  const expected: Record<string, string[]> = {
    ask: ["run", "run", "run", "run", "ask", "ask", "ask", "ask", "ask"],
    "auto-edit": ["run", "run", "run", "run", "run", "run", "ask", "ask", "ask"],
    "full-auto": ["run", "run", "run", "run", "run", "run", "run", "run", "run"],
  };
  for (const [modeId, decisions] of Object.entries(expected)) {
    const actual = [];
    for (const tool of tools) actual.push(await codingDecision(tool, modeId));
    assert.deepEqual(actual, decisions, modeId);
  }
});

test("in the coding profile a tool the gate does not know asks, except in full auto", async () => {
  for (const toolName of ["fetch", "Read", "mcp_fake_navigate", "constructor"]) {
    assert.equal(await codingDecision(toolName, "ask"), "ask", toolName);
    assert.equal(await codingDecision(toolName, "auto-edit"), "ask", toolName);
    assert.equal(await codingDecision(toolName, "full-auto"), "run", toolName);
  }
});

test("in the coding profile a mode id it does not list asks for every tool, read included", async () => {
  for (const modeId of ["yolo", "auto", "default", "constructor", "__proto__", "toString"]) {
    assert.equal(await codingDecision("read", modeId), "ask", modeId);
    assert.equal(await codingDecision("bash", modeId), "ask", modeId);
  }
});

test("in the coding profile, a gate given no working directory asks for every file tool call that names a path, except in full auto", async () => {
  const gate = createPermissionGate(codingProfile);
  for (const [modeId, expected] of [["ask", 1], ["auto-edit", 1], ["full-auto", 0]] as const) {
    const { ask, asked } = askerAnswering("allow-once");
    await gate.decide({ id: "call-1", toolName: "read", input: { path: "notes.txt" } }, { modeId, ask, cancelled: new AbortController().signal });
    assert.equal(asked.length, expected, modeId);
  }
});

test("an asker that fails makes the decision fail", async () => {
  const gate = createPermissionGate(browserProfile);
  const ask: AskUser = async () => {
    throw new Error("connection closed");
  };

  await assert.rejects(gate.decide(call, { modeId: "default", ask, cancelled: new AbortController().signal }), /connection closed/);
});
