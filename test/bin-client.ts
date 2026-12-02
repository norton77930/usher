// A JSON-RPC client for the built bin entry (dist/bin.js) run as a real subprocess over stdio,
// with the scripted model from bin-scripted-model.ts. Used by bin.test.ts and its fixture.
import { spawn } from "node:child_process";
import path from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const SCRIPTED_MODEL = new URL("./bin-scripted-model.ts", import.meta.url).href;
/** A preload under which the bin's model runtime never becomes ready (bin-stalled-runtime.ts). */
export const STALLED_RUNTIME = new URL("./bin-stalled-runtime.ts", import.meta.url).href;

export interface Message {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}

/**
 * How long one request to a bin subprocess may take, startup included. Below the test timeout,
 * so a reply that never comes fails the test with a message naming the request and how far the
 * bin got, rather than only "test timed out".
 *
 * A bin start is mostly loading Pi's package: about 5 s on an idle machine, and 10 s to 52 s
 * measured with every core busy (issue #12). The bound leaves room for that worst case.
 */
const CALL_BOUND_MS = 90_000;

/**
 * One bin subprocess with the scripted model, over `home` (its HOME and USHER_HOME parent), with
 * `env` added to its environment, and `preload` (default: the scripted model) loaded first. `call`
 * sends a request and resolves with its reply; `received` holds every line in order.
 *
 * The subprocess never outlives the test `t`. A bin left running keeps the test file's process
 * alive, and the suite then hangs instead of failing. A test that times out goes on running its
 * body after its after-hooks, so the bin is killed when the test ends (after-hook) or times out
 * (its signal), every pending call rejects once the bin exits, and no bin starts once `t` is over.
 */
export function startUsher(t: TestContext, home: string, env: Record<string, string> = {}, preload = SCRIPTED_MODEL) {
  if (t.signal.aborted) throw new Error("not starting a bin: the test has already timed out or been cancelled");
  const startedAt = Date.now();
  const child = spawn(process.execPath, ["--import", preload, BIN], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: path.join(home, "pi-agent"),
      USHER_HOME: path.join(home, "usher"),
      ...env,
    },
  });
  // Writing to a bin that already exited fails the pending call (below), not the test process.
  child.stdin.on("error", () => undefined);
  let running = true;
  const pending = new Map<number, { resolve: (msg: Message) => void; reject: (error: Error) => void }>();
  let stderr = "";
  // On `close`, not `exit`: the bin's stdout and stderr can still deliver lines after it exits.
  const exited = new Promise<number | null>((resolve) =>
    child.on("close", (code, signal) => {
      running = false;
      for (const call of pending.values()) call.reject(new Error(`the bin exited (${signal ?? code}) before replying; stderr:\n${stderr}`));
      pending.clear();
      resolve(code);
    }),
  );
  const stop = () => {
    if (running) child.kill("SIGKILL");
  };
  t.signal.addEventListener("abort", stop, { once: true });
  t.after(stop);
  const received: Message[] = [];
  let buffer = "";
  /** Milliseconds from spawn until the bin reported it serves ACP. */
  let readyAfterMs: number | undefined;
  child.stderr.setEncoding("utf8").on("data", (d: string) => {
    stderr += d;
    if (readyAfterMs === undefined && stderr.includes("usher: serving ACP on stdio")) readyAfterMs = Date.now() - startedAt;
  });
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    buffer += d;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, nl)) as Message;
      buffer = buffer.slice(nl + 1);
      received.push(msg);
      if (typeof msg.id === "number" && !msg.method) pending.get(msg.id)?.resolve(msg);
    }
  });
  let nextId = 1;
  return {
    pid: child.pid,
    received,
    stderr: () => stderr,
    /**
     * Send a request. Rejects if the bin exits first, or if no reply comes within CALL_BOUND_MS
     * (the bin is then killed).
     */
    call(method: string, params: unknown): Promise<Message> {
      if (!running) return Promise.reject(new Error(`not sending ${method}: the bin has exited; stderr:\n${stderr}`));
      const id = nextId++;
      const sentAt = Date.now();
      let timer: NodeJS.Timeout | undefined;
      const reply = new Promise<Message>((resolve, reject) => {
        const settle = () => {
          clearTimeout(timer);
          pending.delete(id);
        };
        pending.set(id, {
          resolve: (msg) => {
            settle();
            resolve(msg);
          },
          reject: (error) => {
            settle();
            reject(new Error(`no reply to ${method}: ${error.message}`));
          },
        });
        timer = setTimeout(() => {
          pending.delete(id);
          child.kill("SIGKILL");
          const ready = readyAfterMs === undefined ? "had not reported ready" : `reported ready ${readyAfterMs} ms after spawn`;
          reject(new Error(`no reply to ${method} after ${Date.now() - sentAt} ms (the bin ${ready}); stderr:\n${stderr}`));
        }, CALL_BOUND_MS);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return reply;
    },
    /** Send a notification (no reply comes). */
    notify(method: string, params: unknown): void {
      if (running) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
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
