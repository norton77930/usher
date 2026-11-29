import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, test } from "node:test";
import * as acp from "@agentclientprotocol/sdk";
import { browserProfile, type Profile } from "../src/profile.ts";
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

test("initialize answers the prompt capabilities exactly: pictures yes, audio and embedded context no", async () => {
  // Hallpass reads these fields to decide what it may put in a prompt (issue #11).
  h = await startHarness();
  const res = await h.initialize();
  assert.deepEqual(res.agentCapabilities?.promptCapabilities, { image: true, audio: false, embeddedContext: false });
});

test("initialize names the agent usher with the package's version", async () => {
  h = await startHarness();
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const res = await h.initialize();
  assert.deepEqual(res.agentInfo, { name: "usher", version });
});

test("the built-in profile leaves the reserved source, version and signature unset, and a profile that sets them still serves", async () => {
  // Spec user story 48: the fields are reserved for later allowlists and signing; P0 has no loader.
  assert.equal(browserProfile.source, undefined);
  assert.equal(browserProfile.version, undefined);
  assert.equal(browserProfile.signature, undefined);

  const declared: Profile = { ...browserProfile, source: "https://example.com/profiles/browser.json", version: "1.2.3", signature: "c2lnbmF0dXJl" };
  h = await startHarness({ profile: declared });
  const { sessionId, modes } = await h.newSession();
  assert.deepEqual(modes?.availableModes, browserProfile.modes.availableModes);
  h.faux.setResponses([fauxAssistantMessage("ok")]);
  assert.equal((await h.prompt(sessionId, "Hello")).stopReason, "end_turn");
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
