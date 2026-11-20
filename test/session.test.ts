import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { startHarness, type Harness } from "./harness.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

test("session/new returns a session id and the default and auto modes, starting in default", async () => {
  h = await startHarness();
  const res = await h.newSession();
  assert.equal(typeof res.sessionId, "string");
  assert.ok(res.sessionId.length > 0);
  assert.deepEqual(
    res.modes?.availableModes.map((m) => m.id),
    ["default", "auto"],
  );
  assert.equal(res.modes?.currentModeId, "default");
});

test("two sessions get different ids", async () => {
  h = await startHarness();
  const a = await h.newSession();
  const b = await h.newSession();
  assert.notEqual(a.sessionId, b.sessionId);
});
