import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import * as acp from "@agentclientprotocol/sdk";
import { fauxAssistantMessage, HALLPASS_INITIALIZE, startHarness, type Harness } from "./harness.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

test("initialize with Hallpass's client capabilities returns the protocol version and agent capabilities", async () => {
  h = await startHarness();
  const res = await h.initialize();
  assert.equal(res.protocolVersion, acp.PROTOCOL_VERSION);
  assert.ok(res.agentCapabilities, "agentCapabilities present");
  // Hallpass resumes through session/load when loadSession is true and no resume capability is set.
  assert.equal(res.agentCapabilities.loadSession, true);
  assert.equal(res.agentCapabilities.sessionCapabilities?.resume, undefined);
  assert.deepEqual(res.agentCapabilities.mcpCapabilities, { http: false, sse: false });
  assert.equal(res.agentInfo?.name, "usher");
});

test("an unknown method gets the standard method-not-found error", async () => {
  h = await startHarness();
  await h.initialize();
  await assert.rejects(h.agent.request("does/not_exist" as "initialize", {} as acp.InitializeRequest), (error: { code: number }) => {
    assert.equal(error.code, -32601);
    return true;
  });
});

test("a malformed request gets the standard invalid-params error", async () => {
  h = await startHarness();
  await h.initialize();
  const bad = { cwd: 42, mcpServers: [] } as unknown as acp.NewSessionRequest;
  await assert.rejects(h.agent.request("session/new", bad), (error: { code: number }) => {
    assert.equal(error.code, -32602);
    return true;
  });
});

test("requests carrying _meta are accepted and _meta is ignored", async () => {
  h = await startHarness();
  await h.agent.request("initialize", { ...HALLPASS_INITIALIZE, _meta: { someClient: { x: 1 } } });
  const { sessionId } = await h.agent.request("session/new", { cwd: h.cwd, mcpServers: [], _meta: { someClient: { y: 2 } } });
  h.faux.setResponses([fauxAssistantMessage("ok")]);
  const res = await h.agent.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "hi", _meta: { z: 3 } }],
    _meta: { someClient: { z: 3 } },
  });
  assert.equal(res.stopReason, "end_turn");
});
