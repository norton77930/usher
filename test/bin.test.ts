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
