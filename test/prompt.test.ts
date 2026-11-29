import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { FAKE_SCREENSHOT_PNG_BASE64, fauxAssistantMessage, fauxText, fauxThinking, startHarness, type Harness } from "./harness.ts";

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
  h.faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 bad request (scripted)" })]);
  await assert.rejects(h.prompt(sessionId, "Hello"), (error: { code: number; message: string; data: { message: string } }) => {
    assert.equal(error.code, -32603);
    assert.match(error.message, /400 bad request \(scripted\)/);
    assert.equal(error.data.message, "400 bad request (scripted)");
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

/** The pictures in the last user message of a model request, as the model received them. */
function imagesIn(context: { messages: { role: string; content: unknown }[] }): { data: string; mimeType: string }[] {
  const last = context.messages.filter((m) => m.role === "user").at(-1);
  const blocks = Array.isArray(last?.content) ? (last.content as { type: string; data?: string; mimeType?: string }[]) : [];
  return blocks.filter((b) => b.type === "image").map((b) => ({ data: b.data!, mimeType: b.mimeType! }));
}

test("a picture in a prompt reaches the model as an image with the same data and type, beside the text", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  let images: { data: string; mimeType: string }[] = [];
  let requestText = "";
  h.faux.setResponses([
    (context) => {
      images = imagesIn(context);
      requestText = JSON.stringify(context.messages.filter((m) => m.role === "user").at(-1)?.content);
      return fauxAssistantMessage("I see it.");
    },
  ]);

  const res = await h.agent.request("session/prompt", {
    sessionId,
    prompt: [
      { type: "text", text: "What is in this picture?" },
      { type: "image", data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" },
    ],
  });

  assert.equal(res.stopReason, "end_turn");
  assert.deepEqual(images, [{ data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" }]);
  assert.match(requestText, /What is in this picture\?/);
});

test("a prompt of one picture and no text works", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  let images: { data: string; mimeType: string }[] = [];
  h.faux.setResponses([
    (context) => {
      images = imagesIn(context);
      return fauxAssistantMessage("A pixel.");
    },
  ]);

  const res = await h.agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "image", data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" }],
  });

  assert.equal(res.stopReason, "end_turn");
  assert.deepEqual(images, [{ data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" }]);
});

test("several pictures reach the model in the order given", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  let images: { data: string; mimeType: string }[] = [];
  h.faux.setResponses([
    (context) => {
      images = imagesIn(context);
      return fauxAssistantMessage("Two.");
    },
  ]);
  const second = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"; // a 1x1 GIF

  await h.agent.request("session/prompt", {
    sessionId,
    prompt: [
      { type: "image", data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" },
      { type: "text", text: "and" },
      { type: "image", data: second, mimeType: "image/gif" },
    ],
  });

  assert.deepEqual(images, [
    { data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" },
    { data: second, mimeType: "image/gif" },
  ]);
});

test("a picture sent to a model that takes none fails with invalid params naming the model, sends no model request, and the session still works", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  await h.agent.request("session/set_config_option", { sessionId, configId: "model", value: "faux/faux-2" });
  let requests = 0;
  h.faux.setResponses([
    () => {
      requests++;
      return fauxAssistantMessage("never");
    },
    () => {
      requests++;
      return fauxAssistantMessage("Text works.");
    },
  ]);

  await assert.rejects(
    h.agent.request("session/prompt", {
      sessionId,
      prompt: [
        { type: "text", text: "Look at this" },
        { type: "image", data: FAKE_SCREENSHOT_PNG_BASE64, mimeType: "image/png" },
      ],
    }),
    (error: { code: number; message: string }) => {
      assert.equal(error.code, -32602);
      assert.match(error.message, /faux-2/);
      assert.match(error.message, /takes no pictures/);
      return true;
    },
  );
  assert.equal(requests, 0, "no model request for the refused prompt");

  assert.equal((await h.prompt(sessionId, "Text only")).stopReason, "end_turn");
  assert.equal(requests, 1);
});

test("audio and embedded resource blocks in a prompt are still dropped", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  let seen = "";
  h.faux.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages.filter((m) => m.role === "user").at(-1)?.content);
      return fauxAssistantMessage("ok");
    },
  ]);

  await h.agent.request("session/prompt", {
    sessionId,
    prompt: [
      { type: "text", text: "Only this" },
      { type: "audio", data: "AAAA", mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "file:///x.txt", text: "embedded secret text" } },
    ],
  });

  assert.match(seen, /Only this/);
  assert.doesNotMatch(seen, /embedded secret text|AAAA/);
});
