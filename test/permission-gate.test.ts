// The permission gate on its own: which tool calls run, which ask, and what an answer leads to.
// The ACP path through the gate is covered end to end in permission.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { browserProfile } from "../src/profile.ts";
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

test("an asker that fails makes the decision fail", async () => {
  const gate = createPermissionGate(browserProfile);
  const ask: AskUser = async () => {
    throw new Error("connection closed");
  };

  await assert.rejects(gate.decide(call, { modeId: "default", ask, cancelled: new AbortController().signal }), /connection closed/);
});
