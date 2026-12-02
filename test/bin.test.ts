// Launches the built bin entry (dist/bin.js, produced by `npm run build`, which `npm test`
// runs first) as a real subprocess and speaks raw JSON-RPC lines to it over stdio.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BIN, type Message, startUsher } from "./bin-client.ts";
import { HALLPASS_INITIALIZE, tempDir, within } from "./harness.ts";

const ABANDONED_FIXTURE = fileURLToPath(new URL("./bin-abandoned-fixture.ts", import.meta.url));

/** The text of the `user_message_chunk` / `agent_message_chunk` updates among `messages`. */
function chunks(messages: Message[]): string[] {
  return messages
    .filter((m) => m.method === "session/update")
    .map((m) => m.params.update)
    .filter((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk")
    .map((u) => `${u.sessionUpdate === "user_message_chunk" ? "user" : "agent"}:${u.content.text}`);
}

test("a session created in one bin process is loaded by id in a new one, and the next prompt sees the earlier turn", async (t) => {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("resume-home");
  const cwd = tempDir("resume-cwd");
  t.after(() => {
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = startUsher(t, home);
  await first.call("initialize", HALLPASS_INITIALIZE);
  const created = (await first.call("session/new", { cwd, mcpServers: [] })).result;
  const sessionId: string = created.sessionId;
  const turn = await first.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Remember apricot" }] });
  assert.equal(turn.result?.stopReason, "end_turn", JSON.stringify(turn.error));
  assert.equal(await first.close(), 0, `first process exit; stderr:\n${first.stderr()}`);

  const second = startUsher(t, home);
  await second.call("initialize", HALLPASS_INITIALIZE);
  const loadReply = second.call("session/load", { sessionId, cwd, mcpServers: [] });
  const loaded = await loadReply;
  const beforeResponse = second.received.slice(0, second.received.indexOf(loaded));
  assert.deepEqual(chunks(beforeResponse), ["user:Remember apricot", "agent:Seen: Remember apricot"], "replayed before the response");
  assert.equal(loaded.result.modes.currentModeId, "default");
  assert.deepEqual(loaded.result.configOptions, created.configOptions);

  const next = second.received.length;
  const again = await second.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Which fruit?" }] });
  assert.equal(again.result?.stopReason, "end_turn", JSON.stringify(again.error));
  const reply = chunks(second.received.slice(next))
    .map((c) => c.replace(/^agent:/, ""))
    .join("");
  assert.equal(reply, "Seen: Remember apricot | Seen: Remember apricot | Which fruit?");
  assert.equal(await second.close(), 0, `second process exit; stderr:\n${second.stderr()}`);
});

test("the bin entry speaks ACP on stdio, logs to stderr only, and exits when stdin closes", async (t) => {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("home");
  const cwd = tempDir("bin-cwd");
  t.after(() => {
    child.kill();
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const child = spawn(process.execPath, [BIN], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      // Keep every Pi and Usher directory away from the real user folders.
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: path.join(home, "pi-agent"),
      USHER_HOME: path.join(home, "usher"),
    },
  });
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));

  let stdout = "";
  let stderr = "";
  const lines: unknown[] = [];
  const waiters: { match: (msg: Record<string, unknown>) => boolean; resolve: (msg: Record<string, unknown>) => void }[] = [];
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    stdout += d;
    let nl: number;
    while ((nl = stdout.indexOf("\n")) >= 0) {
      const line = stdout.slice(0, nl);
      stdout = stdout.slice(nl + 1);
      const msg = JSON.parse(line) as Record<string, unknown>; // throws if stdout carries a non-JSON line
      lines.push(msg);
      const i = waiters.findIndex((w) => w.match(msg));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    }
  });
  const send = (line: string) => child.stdin.write(line + "\n");
  const reply = (id: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => waiters.push({ match: (m) => m.id === id, resolve }));

  const initReply = reply(1);
  send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: HALLPASS_INITIALIZE }));
  const init = (await initReply).result as { protocolVersion: number };
  assert.equal(init.protocolVersion, 1);

  const newReply = reply(2);
  send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers: [] } }));
  const created = (await newReply).result as { sessionId: string; modes: { currentModeId: string } };
  assert.equal(typeof created.sessionId, "string");
  assert.equal(created.modes.currentModeId, "default");

  const unknownReply = reply(3);
  send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "does/not_exist", params: {} }));
  assert.equal(((await unknownReply).error as { code: number }).code, -32601);

  const parseReply = reply(null);
  send("this is not json");
  assert.equal(((await parseReply).error as { code: number }).code, -32700);

  child.stdin.end();
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 15000))]);
  assert.equal(code, 0, `exit code; stderr:\n${stderr}`);

  assert.equal(stdout, "", "no partial line left on stdout");
  for (const msg of lines) assert.equal((msg as { jsonrpc: string }).jsonrpc, "2.0");
  assert.match(stderr, /usher: serving ACP on stdio/);
});

test("a bin process killed between turns loses nothing: a new process replays every completed turn", async (t) => {
  const home = tempDir("kill-home");
  const cwd = tempDir("kill-cwd");
  t.after(() => {
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = startUsher(t, home);
  await first.call("initialize", HALLPASS_INITIALIZE);
  const { sessionId } = (await first.call("session/new", { cwd, mcpServers: [] })).result;
  for (const text of ["One", "Two"]) {
    const turn = await first.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.equal(turn.result?.stopReason, "end_turn", JSON.stringify(turn.error));
  }
  await first.kill();

  const second = startUsher(t, home);
  await second.call("initialize", HALLPASS_INITIALIZE);
  const loaded = await second.call("session/load", { sessionId, cwd, mcpServers: [] });
  assert.ok(loaded.result, JSON.stringify(loaded.error));
  assert.deepEqual(chunks(second.received), ["user:One", "agent:Seen: One", "user:Two", "agent:Seen: One | Seen: One | Two"]);
  assert.equal(await second.close(), 0, `stderr:\n${second.stderr()}`);
});

// Pi waits up to 30 s on a held auth-file lock before it gives up or takes the lock over; a
// cancelled turn must not wait for that.
test("session/cancel answers a prompt at once while its credential reads wait on the auth file's lock", async (t) => {
  const home = tempDir("cancel-lock-home");
  const cwd = tempDir("cancel-lock-cwd");
  t.after(() => {
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const authFile = path.join(home, "pi-agent", "auth.json");
  fs.mkdirSync(path.dirname(authFile), { recursive: true });
  fs.writeFileSync(authFile, "{}");

  const usher = startUsher(t, home);
  await usher.call("initialize", HALLPASS_INITIALIZE);
  const { sessionId } = (await usher.call("session/new", { cwd, mcpServers: [] })).result;
  // Another holder of Pi's lock, and a changed file, so the next read must wait on the lock.
  fs.mkdirSync(`${authFile}.lock`);
  fs.writeFileSync(authFile, "{    }");

  const prompt = usher.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hello" }] });
  usher.notify("session/cancel", { sessionId });
  const answer = await within("the cancelled prompt's answer while the lock is still held", prompt, 15_000);
  assert.equal(answer.result?.stopReason, "cancelled", JSON.stringify(answer.error));
  fs.rmdirSync(`${authFile}.lock`);
  assert.equal(await usher.close(), 0, `stderr:\n${usher.stderr()}`);
});

// A timed-out test's body keeps running after its after-hooks; a bin it leaves running holds the
// test file's process open, and the suite then hangs instead of failing.
test("a bin test that times out leaves no bin running, not even one its abandoned body starts later", { timeout: 120_000 }, async (t) => {
  const dir = tempDir("abandoned");
  const pidFile = path.join(dir, "pids");
  fs.writeFileSync(pidFile, "");
  const bins = () => fs.readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // Without NODE_TEST_CONTEXT (set for this file by the test runner) the fixture runs as a plain process.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const fixture = spawn(process.execPath, [ABANDONED_FIXTURE], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, USHER_FIXTURE_PIDS: pidFile },
  });
  const exited = new Promise<number | null>((resolve) => fixture.on("close", (code) => resolve(code)));
  t.after(() => {
    fixture.kill("SIGKILL");
    for (const pid of bins()) if (alive(pid)) process.kill(pid, "SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let output = "";
  fixture.stdout.setEncoding("utf8").on("data", (d: string) => (output += d));
  fixture.stderr.setEncoding("utf8").on("data", (d: string) => (output += d));

  const code = await within("the fixture process to exit", exited, 90_000);
  assert.equal(code, 1, output);
  assert.match(output, /test timed out after 500ms/);
  assert.ok(bins().length > 0, "the fixture started a bin");
  assert.deepEqual(bins().filter(alive), [], "bins still running");
});
