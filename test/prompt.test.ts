import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking, startHarness, type Harness } from "./harness.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

function chunkText(updates: { sessionUpdate: string }[]): string {
  return updates
    .map((u) => ("content" in u && (u.content as { type: string; text?: string }).type === "text" ? (u.content as { text: string }).text : ""))
    .join("");
}

test("session/prompt streams thought and message chunks before resolving with end_turn", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  h.faux.setResponses([fauxAssistantMessage([fauxThinking("Let me think."), fauxText("Hello from Usher.")])]);

  const res = await h.prompt(sessionId, "Say hello");

  assert.equal(res.stopReason, "end_turn");
  assert.equal(chunkText(h.updatesFor(sessionId, "agent_thought_chunk")), "Let me think.");
  assert.equal(chunkText(h.updatesFor(sessionId, "agent_message_chunk")), "Hello from Usher.");
  const kinds = h.updatesFor(sessionId).map((u) => u.sessionUpdate);
  assert.ok(kinds.indexOf("agent_thought_chunk") < kinds.indexOf("agent_message_chunk"), "thought before message");
});

test("a second prompt in the same session sends the first turn to the model as context", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  let secondRequest: { role: string; content: unknown }[] = [];
  h.faux.setResponses([
    fauxAssistantMessage("The code word is pelican."),
    (context) => {
      secondRequest = context.messages as { role: string; content: unknown }[];
      return fauxAssistantMessage("You told me: pelican.");
    },
  ]);

  assert.equal((await h.prompt(sessionId, "Remember the code word.")).stopReason, "end_turn");
  assert.equal((await h.prompt(sessionId, "What was the code word?")).stopReason, "end_turn");

  const transcript = secondRequest
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => `${m.role}: ${JSON.stringify(m.content)}`);
  assert.equal(transcript.length, 3, transcript.join("\n"));
  assert.match(transcript[0], /^user: .*Remember the code word\./);
  assert.match(transcript[1], /^assistant: .*The code word is pelican\./);
  assert.match(transcript[2], /^user: .*What was the code word\?/);
});

test("a model that stops at its token limit ends the turn with max_tokens", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  h.faux.setResponses([fauxAssistantMessage("Cut sho", { stopReason: "length" })]);
  assert.equal((await h.prompt(sessionId, "Write a lot")).stopReason, "max_tokens");
});

test("a model request failure becomes a JSON-RPC error carrying the reason in data.message", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  h.faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limited (scripted)" })]);
  await assert.rejects(h.prompt(sessionId, "Hello"), (error: { code: number; message: string; data: { message: string } }) => {
    assert.equal(error.code, -32603);
    assert.match(error.message, /429 rate limited \(scripted\)/);
    assert.equal(error.data.message, "429 rate limited (scripted)");
    return true;
  });
});

test("a prompt for an unknown session fails with Session not found", async () => {
  h = await startHarness();
  await h.newSession();
  await assert.rejects(h.prompt("no-such-session", "Hello"), (error: { code: number; message: string }) => {
    assert.equal(error.code, -32002);
    assert.match(error.message, /Session not found: no-such-session/);
    return true;
  });
});
