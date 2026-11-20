// Launches the built bin entry (dist/bin.js, produced by `npm run build`, which `npm test`
// runs first) as a real subprocess and speaks raw JSON-RPC lines to it over stdio.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HALLPASS_INITIALIZE, tempDir } from "./harness.ts";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const SCRIPTED_MODEL = new URL("./bin-scripted-model.ts", import.meta.url).href;

interface Message {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}

/**
 * One bin subprocess with the scripted model, over `home` (its HOME and USHER_HOME parent).
 * `call` sends a request and resolves with its reply; `received` holds every line in order.
 */
function startUsher(home: string) {
  const child = spawn(process.execPath, ["--import", SCRIPTED_MODEL, BIN], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, "pi-agent"), USHER_HOME: path.join(home, "usher") },
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const received: Message[] = [];
  const pending = new Map<number, (msg: Message) => void>();
  let stderr = "";
  let buffer = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    buffer += d;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, nl)) as Message;
      buffer = buffer.slice(nl + 1);
      received.push(msg);
      if (typeof msg.id === "number" && !msg.method) pending.get(msg.id)?.(msg);
    }
  });
  let nextId = 1;
  return {
    received,
    stderr: () => stderr,
    call(method: string, params: unknown): Promise<Message> {
      const id = nextId++;
      const reply = new Promise<Message>((resolve) => pending.set(id, resolve));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return reply;
    },
    /** Kill the process without warning and wait for it to be gone. */
    async kill(): Promise<void> {
      child.kill("SIGKILL");
      await exited;
    },
    /** Close stdin and wait for the process to exit; kills it after 15 s. */
    async close(): Promise<number | null | "killed"> {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 15000);
      const code = await exited;
      clearTimeout(timer);
      return child.killed ? "killed" : code;
    },
  };
}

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

  const first = startUsher(home);
  await first.call("initialize", HALLPASS_INITIALIZE);
  const created = (await first.call("session/new", { cwd, mcpServers: [] })).result;
  const sessionId: string = created.sessionId;
  const turn = await first.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Remember apricot" }] });
  assert.equal(turn.result?.stopReason, "end_turn", JSON.stringify(turn.error));
  assert.equal(await first.close(), 0, `first process exit; stderr:\n${first.stderr()}`);

  const second = startUsher(home);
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
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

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

  const first = startUsher(home);
  await first.call("initialize", HALLPASS_INITIALIZE);
  const { sessionId } = (await first.call("session/new", { cwd, mcpServers: [] })).result;
  for (const text of ["One", "Two"]) {
    const turn = await first.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    assert.equal(turn.result?.stopReason, "end_turn", JSON.stringify(turn.error));
  }
  await first.kill();

  const second = startUsher(home);
  await second.call("initialize", HALLPASS_INITIALIZE);
  const loaded = await second.call("session/load", { sessionId, cwd, mcpServers: [] });
  assert.ok(loaded.result, JSON.stringify(loaded.error));
  assert.deepEqual(chunks(second.received), ["user:One", "agent:Seen: One", "user:Two", "agent:Seen: One | Seen: One | Two"]);
  assert.equal(await second.close(), 0, `stderr:\n${second.stderr()}`);
});
