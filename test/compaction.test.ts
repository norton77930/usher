// Pi's automatic context compaction (Hallpass 042 U4, Usher issue #10). Pi compacts when the
// context comes within `reserveTokens` of the model's context window, checking at the end of a
// turn, before a prompt's first model request and between a turn's tool rounds (the tests here
// cover all three, the last as a control and a cancelled turn that must not compact): the model
// writes a summary of the older turns (a request of its own, never streamed to the client), and
// from then on the model sees the summary instead of them. The session file keeps every message.
// With compaction on, Pi also takes a reply cut at a length limit below the model's maximum (a
// request clamped to the room left in the context) out of the context, and compacts and retries
// the turn once when there is something to compact.
import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, test } from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import { RETRY_NOTE } from "../src/adapter.ts";
import { fakeMcpServer, fauxAssistantMessage, fauxToolCall, startHarness, tempDir, waitUntil, within, type Harness } from "./harness.ts";

const open: Harness[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * The faux model's context window is 128 000 tokens. With this reserve the threshold is 650
 * tokens: each turn below adds about 210 (faux counts 4 characters a token) to a first turn of
 * about 350, so turn 3 is the first to cross it. Keeping 150 tokens keeps the last turn (its
 * question and answer are about 100 each) and cuts at its question.
 */
const SMALL_CONTEXT = { reserveTokens: 128_000 - 650, keepRecentTokens: 150 };
const SUMMARY = "SUMMARY: the user asked three long questions.";
const PROMPTLY_MS = 5000;

async function usher(options: Parameters<typeof startHarness>[0] = {}): Promise<Harness> {
  const h = await startHarness({ compaction: SMALL_CONTEXT, ...options });
  open.push(h);
  return h;
}

function sharedDirs() {
  const shared = { agentDir: tempDir("compact-home"), cwd: tempDir("compact-cwd") };
  dirs.push(shared.agentDir, shared.cwd);
  return shared;
}

type Context = { messages: { role: string; content?: unknown }[] };

function textOf(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  return ((message.content ?? []) as { type: string; text?: string }[]).map((b) => (b.type === "text" ? b.text : "")).join("");
}

/** Whether a model request is one of Pi's summary requests (its one user message holds the session's messages). */
function isSummaryRequest(context: Context): boolean {
  return /^(<conversation>|# Conversation)/.test(textOf(context.messages.find((m) => m.role === "user") ?? {}));
}

const question = (n: number) => `Question ${n}: ${"q".repeat(400)}`;
const answer = (n: number) => `Answer ${n}: ${"a".repeat(400)}`;

/**
 * A scripted model: summary requests get SUMMARY, other requests answer the latest question.
 * `requests` records every non-summary request's messages as `role:text`, `summaries` counts summaries.
 */
function scriptedModel(h: Harness) {
  const requests: string[][] = [];
  let summaries = 0;
  const step = (context: Context) => {
    if (isSummaryRequest(context)) {
      summaries++;
      return fauxAssistantMessage(SUMMARY);
    }
    requests.push(context.messages.filter((m) => m.role !== "system").map((m) => `${m.role}:${textOf(m)}`));
    const last = textOf([...context.messages].reverse().find((m) => m.role === "user") ?? {});
    return fauxAssistantMessage(answer(Number(/^Question (\d+)/.exec(last)?.[1])));
  };
  h.faux.setResponses(Array.from({ length: 20 }, () => step));
  return { requests, summaries: () => summaries };
}

/** The replayed or streamed transcript: `user:` / `agent:` text per chunk, other updates by kind. */
function transcript(updates: acp.SessionUpdate[]): string[] {
  return updates.map((u) => {
    if (u.sessionUpdate === "user_message_chunk" && u.content.type === "text") return `user:${u.content.text}`;
    if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") return `agent:${u.content.text}`;
    return u.sessionUpdate;
  });
}

const compactions = (h: Harness, sessionId: string) => h.sessionEntries(sessionId).filter((e) => e.type === "compaction");

test("a session that crosses the threshold is compacted with the model's summary, and the next turn sees the summary", async () => {
  const h = await usher();
  const { sessionId } = await h.newSession();
  const model = scriptedModel(h);

  for (const n of [1, 2]) assert.equal((await h.prompt(sessionId, question(n))).stopReason, "end_turn");
  assert.equal(compactions(h, sessionId).length, 0, "no compaction below the threshold");
  assert.equal((await h.prompt(sessionId, question(3))).stopReason, "end_turn");
  assert.equal(compactions(h, sessionId).length, 1, "turn 3 crossed the threshold");
  assert.equal(compactions(h, sessionId)[0].summary, SUMMARY);
  assert.equal(model.summaries(), 1);

  assert.equal((await h.prompt(sessionId, question(4))).stopReason, "end_turn");
  const fourth = model.requests.at(-1)!;
  assert.ok(fourth.some((line) => line.includes(SUMMARY)), "the model sees the summary");
  assert.ok(!fourth.some((line) => line.includes(question(1))), "and no longer the first question");
  assert.equal(fourth.at(-1), `user:${question(4)}`);

  // The client saw each answer once, and never the summary.
  const agentText = transcript(h.updatesFor(sessionId))
    .filter((line) => line.startsWith("agent:"))
    .map((line) => line.slice("agent:".length))
    .join("");
  assert.equal(agentText, [1, 2, 3, 4].map(answer).join(""));
  assert.ok(!h.agentOutput().includes(SUMMARY));
});

test("session/load of a compacted session replays every stored message once, as text, and not the summary", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession();
  scriptedModel(first);
  for (const n of [1, 2, 3]) await first.prompt(sessionId, question(n));
  assert.equal(compactions(first, sessionId).length, 1);
  await open.pop()!.close();

  const second = await usher(shared);
  await second.loadSession(sessionId);

  assert.deepEqual(
    transcript(second.updatesFor(sessionId)),
    [1, 2, 3].flatMap((n) => [`user:${question(n)}`, `agent:${answer(n)}`]),
  );
  const model = scriptedModel(second);
  assert.equal((await second.prompt(sessionId, question(4))).stopReason, "end_turn");
  const fourth = model.requests.at(-1)!;
  assert.ok(fourth.some((line) => line.includes(SUMMARY)), "after the load the model still sees the summary");
  assert.ok(!fourth.some((line) => line.includes(question(1))));
});

test("session/cancel while a compaction is running ends the turn as cancelled promptly; the next turn compacts first", async () => {
  const h = await usher();
  const { sessionId } = await h.newSession();
  scriptedModel(h);
  for (const n of [1, 2]) await h.prompt(sessionId, question(n));
  let summaryAsked = false;
  // The summary request answers only once it is aborted, as a provider does when its request is cancelled.
  h.faux.setResponses([
    fauxAssistantMessage(answer(3)),
    (_context, options) => {
      summaryAsked = true;
      return new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage(SUMMARY))));
    },
  ]);

  const prompt = h.prompt(sessionId, question(3));
  await waitUntil("the summary request", () => summaryAsked);
  await h.cancel(sessionId);

  assert.equal((await within("the cancelled prompt", prompt, PROMPTLY_MS)).stopReason, "cancelled");
  assert.equal(compactions(h, sessionId).length, 0);

  // Pi checks the threshold again before the next prompt, so the cancelled compaction runs then.
  const model = scriptedModel(h);
  assert.equal((await h.prompt(sessionId, question(4))).stopReason, "end_turn");
  assert.ok(compactions(h, sessionId).length >= 1);
  assert.ok(model.requests.at(-1)!.some((line) => line.includes(SUMMARY)), "turn 4's request came after the compaction");
});

/**
 * Turns 1-2, then turn 3 whose first reply is a tool call, with `outcome` as the client's answer
 * to its permission request. A second model request of the turn answers in text. Counts the
 * summary requests that come after the tool call and before any second answer request: those of
 * the mid-turn compaction check at the tool round.
 */
async function toolRoundTurn(outcome: "cancelled" | "reject") {
  const h = await usher();
  const server = fakeMcpServer();
  const { sessionId } = await h.newSession({ mcpServers: [server.entry] });
  scriptedModel(h);
  for (const n of [1, 2]) assert.equal((await h.prompt(sessionId, question(n))).stopReason, "end_turn");
  // The tool definitions count toward the context, so Pi may already have compacted by now.
  const compactionsBefore = compactions(h, sessionId).length;
  let requests = 0;
  let summaryAtToolRound = 0;
  const step = (context: Context) => {
    if (isSummaryRequest(context)) {
      if (requests === 1) summaryAtToolRound++;
      return fauxAssistantMessage(SUMMARY);
    }
    requests++;
    if (requests > 1) return fauxAssistantMessage(answer(3));
    return fauxAssistantMessage([fauxToolCall("mcp__fake__click", { selector: "#buy" }, { id: "call_tool_round" })], { stopReason: "toolUse" });
  };
  h.faux.setResponses(Array.from({ length: 10 }, () => step));
  h.answerPermissions(outcome);
  const response = await within("the prompt", h.prompt(sessionId, question(3)), PROMPTLY_MS);
  return {
    stopReason: response.stopReason,
    toolCalls: server.calls(),
    requests,
    summaryAtToolRound,
    newCompactions: compactions(h, sessionId).length - compactionsBefore,
  };
}

test("control for the next test: with the permission rejected, the check at turn 3's tool round asks for a summary", async () => {
  const turn = await toolRoundTurn("reject");

  assert.equal(turn.stopReason, "end_turn");
  assert.deepEqual(turn.toolCalls, [], "the rejected tool did not run");
  assert.equal(turn.summaryAtToolRound, 1, "the tool round is over the threshold and has something to compact");
  assert.ok(turn.newCompactions >= 1);
});

test("a turn cancelled through a permission answer, with no session/cancel, makes no summary request at its tool round", async () => {
  // Not vacuous only while the control above shows this same tool round asking for a summary.
  const turn = await toolRoundTurn("cancelled");

  assert.equal(turn.stopReason, "cancelled");
  assert.deepEqual(turn.toolCalls, [], "the tool did not run");
  assert.equal(turn.requests, 1, "the model was asked once, for the tool call");
  assert.equal(turn.summaryAtToolRound, 0, "no summary request was made");
  assert.equal(turn.newCompactions, 0, "and nothing was compacted in turn 3");
});

const CUT = "Answer 3: aaaa";

test("a reply cut at a length limit, with nothing to compact, ends as max_tokens and a reload still shows it", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession();
  first.faux.setResponses([fauxAssistantMessage(CUT, { stopReason: "length" })]);

  assert.equal((await first.prompt(sessionId, question(3))).stopReason, "max_tokens");
  assert.equal(compactions(first, sessionId).length, 0);
  await open.pop()!.close();

  const second = await usher(shared);
  await second.loadSession(sessionId);
  assert.deepEqual(transcript(second.updatesFor(sessionId)), [`user:${question(3)}`, `agent:${CUT}`]);
});

test("a reply cut at a length limit in a long session is compacted and retried once: the note, then the retried reply", async () => {
  const shared = sharedDirs();
  const first = await usher(shared);
  const { sessionId } = await first.newSession();
  scriptedModel(first);
  for (const n of [1, 2]) await first.prompt(sessionId, question(n));
  let cut = false;
  const step = (context: Context) => {
    if (isSummaryRequest(context)) return fauxAssistantMessage(SUMMARY);
    if (!cut) {
      cut = true;
      return fauxAssistantMessage(CUT, { stopReason: "length" });
    }
    return fauxAssistantMessage(answer(3));
  };
  first.faux.setResponses(Array.from({ length: 10 }, () => step));
  const before = first.updates.length;

  assert.equal((await first.prompt(sessionId, question(3))).stopReason, "end_turn");
  const turn = transcript(first.updates.slice(before).map((n) => n.update)).filter((line) => line.startsWith("agent:"));
  assert.equal(turn.map((line) => line.slice("agent:".length)).join(""), `${CUT}${RETRY_NOTE}${answer(3)}`);
  assert.ok(compactions(first, sessionId).length >= 1);
  await open.pop()!.close();

  const second = await usher(shared);
  await second.loadSession(sessionId);
  assert.deepEqual(
    transcript(second.updatesFor(sessionId)),
    [1, 2, 3].flatMap((n) => [`user:${question(n)}`, `agent:${answer(n)}`]),
    "the retried reply replaces the cut one",
  );
});
