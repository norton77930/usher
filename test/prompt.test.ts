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

test("prompt text that looks like a Pi command or template reaches the model verbatim", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  const texts = ["/mcp", "/mcp login hallpass", "/skill:review the page", "/compact now"];
  const seen: string[] = [];
  h.faux.setResponses(
    texts.map(() => (context: { messages: { role: string; content: unknown }[] }) => {
      const last = context.messages.filter((m) => m.role === "user").at(-1);
      const content = last?.content;
      seen.push(typeof content === "string" ? content : (content as { type: string; text?: string }[]).map((b) => b.text ?? "").join(""));
      return fauxAssistantMessage("ok");
    }),
  );

  for (const text of texts) assert.equal((await h.prompt(sessionId, text)).stopReason, "end_turn", text);

  assert.deepEqual(seen, texts);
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

test("a model error whose text carries a key or bearer token reaches the client redacted and capped", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  const secrets = {
    key: "sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lz",
    bearer: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl",
    field: "q8w7e6r5t4y3u2i1o0p9",
  };
  const body = `401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key: ${secrets.key}"},"request":{"headers":{"Authorization":"Bearer ${secrets.bearer}","api_key":"${secrets.field}"}}}`;
  const long = `${body} ${"detail ".repeat(400)}`;
  h.faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: long })]);

  await assert.rejects(h.prompt(sessionId, "Hello"), (error: { code: number; message: string; data: { message: string } }) => {
    assert.equal(error.code, -32603);
    assert.match(error.message, /^401 .*authentication_error/);
    assert.match(error.message, /\[redacted\]/);
    assert.equal(error.data.message, error.message);
    assert.ok(error.message.length <= 501, `capped: ${error.message.length} characters`);
    for (const [what, value] of Object.entries(secrets)) assert.ok(!error.message.includes(value), `${what} is redacted`);
    return true;
  });
  for (const [what, value] of Object.entries(secrets)) assert.ok(!h.agentOutput().includes(value), `${what} never reaches the wire`);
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
