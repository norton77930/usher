// Start-up order (Hallpass 042 R-564): Usher serves ACP before its model runtime exists. Only the
// requests that need models wait for the runtime; one that cannot be created fails them readably.
import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, test } from "node:test";
import * as acp from "@agentclientprotocol/sdk";
import { STALLED_RUNTIME, startUsher } from "./bin-client.ts";
import { HALLPASS_INITIALIZE, startHarness, tempDir, within, type Harness } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("initialize answers while the model runtime is still being created, and session/new waits for it", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  h = await startHarness({ modelRuntime: (runtime) => gate.then(() => runtime) });

  const init = await within("initialize while the runtime is pending", h.initialize(), 5_000);
  assert.equal(init.protocolVersion, acp.PROTOCOL_VERSION);

  let answered = false;
  const created = h.newSession().finally(() => (answered = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(answered, false, "session/new waits for the runtime");

  release();
  const session = await within("session/new once the runtime is ready", created);
  assert.equal(typeof session.sessionId, "string");
  assert.ok(session.configOptions?.some((o) => o.category === "model"), "the model option, from the runtime");
});

test("a model runtime that cannot be created fails the requests that need it readably; the connection keeps serving", async () => {
  h = await startHarness({ modelRuntime: () => Promise.reject(new Error("auth.json is not valid JSON")) });
  assert.equal((await h.initialize()).protocolVersion, acp.PROTOCOL_VERSION);
  const readable = (error: { code: number; message: string; data?: { message?: string } }) => {
    assert.equal(error.code, -32603);
    assert.match(error.message, /Usher could not load its models/);
    assert.match(error.message, /auth\.json is not valid JSON/);
    assert.equal(error.data?.message, error.message);
    return true;
  };
  await assert.rejects(h.newSession(), readable);
  await assert.rejects(h.loadSession("0190b7d2-6f1e-7c3a-9a2b-1c2d3e4f5a6b"), readable);
  // The failed session/new left no session file behind.
  const sessions = `${h.agentDir}/sessions`;
  assert.deepEqual(fs.existsSync(sessions) ? fs.readdirSync(sessions) : [], []);
  // Still serving.
  assert.equal((await h.initialize()).protocolVersion, acp.PROTOCOL_VERSION);
});

test("the bin answers initialize while its model runtime never becomes ready, and still exits when stdin closes", async (t) => {
  const home = tempDir("stalled-home");
  const cwd = tempDir("stalled-cwd");
  t.after(() => {
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const usher = startUsher(t, home, {}, STALLED_RUNTIME);
  const init = await usher.call("initialize", HALLPASS_INITIALIZE);
  assert.equal(init.result?.protocolVersion, acp.PROTOCOL_VERSION, JSON.stringify(init.error));

  const created = usher.call("session/new", { cwd, mcpServers: [] });
  created.catch(() => undefined);
  const early = await Promise.race([created.then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 1_000))]);
  assert.equal(early, "waiting", "session/new waits for the runtime");
  assert.equal(await usher.close(), 0, `exit; stderr:\n${usher.stderr()}`);
});
