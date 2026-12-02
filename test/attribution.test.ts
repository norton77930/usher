// Pi's attribution headers (Usher issue #38). Pi adds `HTTP-Referer`, `X-OpenRouter-*`,
// `X-BILLING-INVOKE-ORIGIN` or `x-opencode-client` to a request to OpenRouter, NVIDIA NIM or
// OpenCode while its install telemetry is on. Usher turns that off on both paths and keeps the
// User-Agent. The headers are read from the request as a local HTTP server received it: each of
// the three providers is pointed at that server, so no request leaves the machine.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { createPiSession } from "../src/adapter.ts";
import { codingProfile } from "../src/profile.ts";
import { startHarness, tempDir, type Harness } from "./harness.ts";

/** The attribution headers Pi sends, as Node lower-cases them, per provider. */
const ATTRIBUTION = {
  openrouter: { "http-referer": "https://pi.dev", "x-openrouter-title": "pi", "x-openrouter-categories": "cli-agent" },
  nvidia: { "x-billing-invoke-origin": "Pi" },
  opencode: { "x-opencode-client": "pi" },
} as const;
type Target = keyof typeof ATTRIBUTION;
const TARGETS = Object.keys(ATTRIBUTION) as Target[];
const ALL_ATTRIBUTION_HEADERS = [...new Set(TARGETS.flatMap((t) => Object.keys(ATTRIBUTION[t])))];

/** A local server that answers every chat completion with "ok" and records the headers it received. */
async function serveModel(): Promise<{ url: string; requests: http.IncomingHttpHeaders[]; close(): Promise<void> }> {
  const requests: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push(req.headers);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "stub", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.write(chunk({ role: "assistant", content: "ok" }, null));
      res.write(chunk({}, "stop"));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

/** Point the three providers at `url`, each with one chat model "stub" and a key. */
function pointAtServer(runtime: ModelRuntime, url: string): void {
  for (const target of TARGETS) {
    runtime.registerProvider(target, {
      baseUrl: url,
      apiKey: "test-key-not-real",
      models: [
        { id: "stub", name: "Stub", api: "openai-completions", input: ["text"], reasoning: false, contextWindow: 100_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ],
    });
  }
}

let server: Awaited<ReturnType<typeof serveModel>>;
let h: Harness | undefined;
let saved: string | undefined;
const dirs: string[] = [];
beforeEach(async () => {
  saved = process.env.PI_TELEMETRY;
  delete process.env.PI_TELEMETRY;
  server = await serveModel();
});
afterEach(async () => {
  if (saved === undefined) delete process.env.PI_TELEMETRY;
  else process.env.PI_TELEMETRY = saved;
  await h?.close();
  h = undefined;
  await server.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** One prompt to `target` through the ACP adapter; the headers of the request the server received. */
async function acpRequest(target: Target): Promise<http.IncomingHttpHeaders> {
  h = await startHarness({ modelRuntime: async (runtime) => (pointAtServer(runtime, server.url), runtime) });
  const { sessionId } = await h.newSession();
  await h.agent.request("session/set_config_option", { sessionId, configId: "model", value: `${target}/stub` });
  assert.equal((await h.prompt(sessionId, "Hi")).stopReason, "end_turn");
  assert.equal(server.requests.length, 1, "one model request reached the local server");
  return server.requests[0]!;
}

/**
 * One prompt to `target` through a session built as `usher code` builds it (createPiSession;
 * terminal.ts reuses its settings). `telemetryToggledOn`: first turn install telemetry on in the
 * session's settings, as the toggle of Pi's /settings does.
 */
async function codeRequest(target: Target, { telemetryToggledOn = false } = {}): Promise<http.IncomingHttpHeaders> {
  const agentDir = tempDir("agent");
  const cwd = tempDir("cwd");
  dirs.push(agentDir, cwd);
  const runtime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  pointAtServer(runtime, server.url);
  const model = (await runtime.getAvailable()).find((m) => m.provider === target && m.id === "stub");
  assert.ok(model, `${target}/stub is usable`);
  const session = await createPiSession({ profile: codingProfile, agentDir }, runtime, cwd, [], { sessionManager: SessionManager.inMemory(), model }, { bind: false });
  try {
    if (telemetryToggledOn) session.settingsManager.setEnableInstallTelemetry(true);
    await session.prompt("Hi");
  } finally {
    session.dispose();
  }
  assert.equal(server.requests.length, 1, "one model request reached the local server");
  return server.requests[0]!;
}

const PATHS = { "the ACP path": acpRequest, "usher code": codeRequest } as const;

for (const [via, request] of Object.entries(PATHS)) {
  for (const target of TARGETS) {
    test(`${via}: a request to ${target} carries no attribution header and keeps Pi's User-Agent`, async () => {
      const headers = await request(target);

      for (const name of ALL_ATTRIBUTION_HEADERS) assert.equal(headers[name], undefined, `${name} is not sent`);
      assert.match(String(headers["user-agent"]), /^pi\/\S+ \(/);
    });

    test(`${via}: PI_TELEMETRY=1 brings back Pi's attribution to ${target}`, async () => {
      process.env.PI_TELEMETRY = "1";

      const headers = await request(target);

      for (const [name, value] of Object.entries(ATTRIBUTION[target])) assert.equal(headers[name], value, name);
      assert.match(String(headers["user-agent"]), /^pi\/\S+ \(/);
    });
  }
}

for (const target of TARGETS) {
  test(`usher code: install telemetry turned on in the session's settings (Pi's /settings) brings no attribution to ${target}`, async () => {
    const headers = await codeRequest(target, { telemetryToggledOn: true });

    for (const name of ALL_ATTRIBUTION_HEADERS) assert.equal(headers[name], undefined, `${name} is not sent`);
    assert.match(String(headers["user-agent"]), /^pi\/\S+ \(/);
  });
}
