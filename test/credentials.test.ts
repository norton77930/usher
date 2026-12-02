// Credentials through the built bin entry, the way Hallpass runs it: a real subprocess with
// Pi's own credential handling (here an environment variable) and nothing offline-unsafe.
// Scans everything the process wrote to stdout and stderr for the secret.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { credentialProblem } from "../src/model-options.ts";
import { openUsherModels } from "../src/sign-ins.ts";
import { HALLPASS_INITIALIZE, tempDir } from "./harness.ts"; // importing the harness also drops credential-like variables from this process's env

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const SECRET = "sk-ant-usher-leak-check-7d41c9e0b6a2f358";

interface Reply {
  result?: any;
  error?: { code: number; message: string; data?: { message?: string } };
}

/** Run the bin entry with `env` added on top of this process's (already credential-free) env, and `preload` loaded first. */
async function withBin(env: Record<string, string>, run: (call: (method: string, params: unknown) => Promise<Reply>) => Promise<void>, preload?: string) {
  assert.ok(fs.existsSync(BIN), `${BIN} missing: run npm run build`);
  const home = tempDir("cred-home");
  const cwd = tempDir("cred-cwd");
  const child = spawn(process.execPath, [...(preload ? ["--import", preload] : []), BIN], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, "pi-agent"), USHER_HOME: path.join(home, "usher"), ...env },
  });
  let stdout = "";
  let stderr = "";
  let buffer = "";
  const pending = new Map<number, (reply: Reply) => void>();
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    stdout += d;
    buffer += d;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, nl)) as Reply & { id?: number };
      buffer = buffer.slice(nl + 1);
      if (typeof msg.id === "number") pending.get(msg.id)?.(msg);
    }
  });
  let nextId = 1;
  const call = (method: string, params: unknown) =>
    new Promise<Reply>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  try {
    assert.equal((await call("initialize", HALLPASS_INITIALIZE)).result.protocolVersion, 1);
    await run((method, params) => call(method, { ...(params as object) }));
    return { cwd, stdout, stderr: () => stderr, all: () => stdout + stderr };
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.on("close", resolve));
    for (const dir of [home, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a key in Pi's environment makes that provider's models selectable and appears nowhere in the output", async () => {
  let output = "";
  const cwd = tempDir("cred-cwd-1");
  try {
    await withBin({ ANTHROPIC_API_KEY: SECRET }, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      const option = created.configOptions.find((o: { category: string }) => o.category === "model");
      assert.ok(option, "a model option");
      const anthropic: string[] = option.options.map((o: { value: string }) => o.value).filter((v: string) => v.startsWith("anthropic/"));
      assert.ok(anthropic.length >= 2, `anthropic models offered: ${anthropic.length}`);
      const other = anthropic.find((v) => v !== option.currentValue)!;
      const switched = (await call("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: other })).result;
      assert.equal(switched.configOptions[0].currentValue, other);
      const refused = (await call("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: "openai/gpt-5" })).error;
      assert.equal(refused?.code, -32602);
    }).then((r) => (output = r.all()));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  assert.ok(output.length > 0);
  assert.ok(!output.includes(SECRET), "the key must not appear on stdout or stderr");
});

/** A temporary Pi agent directory (never the real ~/.pi) whose auth.json holds `entries`. */
function piDirWith(entries: Record<string, unknown>): string {
  const piDir = tempDir("cred-pi");
  fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify(entries));
  return piDir;
}

const IN_A_DAY = Date.now() + 24 * 3600_000;

test("a Claude Pro/Max, Codex CLI or GitHub Copilot login in Pi's auth.json is never used, the prompt says so, and no token appears", async () => {
  // Hallpass 042 D-042-6: only API keys and Sign in with ChatGPT.
  const tokens = {
    anthropic: "sk-ant-oat01-usher-login-check-5c2e9a17f04b",
    codex: "usher-codex-login-check-1b7e40c9d2a5",
    copilot: "gho_usherCopilotLoginCheck93d1f5",
  };
  const piDir = piDirWith({
    anthropic: { type: "oauth", access: tokens.anthropic, refresh: `${tokens.anthropic}-r`, expires: IN_A_DAY },
    "openai-codex": { type: "oauth", access: tokens.codex, refresh: `${tokens.codex}-r`, expires: IN_A_DAY, accountId: "acct" },
    "github-copilot": { type: "oauth", access: tokens.copilot, refresh: `${tokens.copilot}-r`, expires: IN_A_DAY },
  });
  const cwd = tempDir("cred-cwd-3");
  let output = "";
  try {
    // GitHub Copilot is refused with any credential, its environment token included.
    const run = await withBin({ PI_CODING_AGENT_DIR: piDir, COPILOT_GITHUB_TOKEN: `${tokens.copilot}-env` }, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      assert.deepEqual(created.configOptions, [], "no model is offered");
      const failed = (await call("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "Hello" }] })).error;
      assert.equal(failed?.code, -32603);
      assert.match(failed!.message, /No model is usable/);
      const [, refused = ""] = /Usher does not use these sign-ins: (.*?)\. Replace/.exec(failed!.message) ?? [];
      // Only the Claude entry has an Usher sign-in that replaces it (#54): its command alone is named.
      assert.match(failed!.message, /\. Replace the stored sign-in with `usher login anthropic --replace`, or add an API key /);
      assert.match(refused, /anthropic \(a Claude Pro\/Max sign-in/);
      assert.match(refused, /openai-codex \(a Codex CLI sign-in/);
      assert.match(refused, /github-copilot \(GitHub Copilot requests present Visual Studio Code/);
      // Providers Usher cannot use at all are not named as lacking an API key.
      const [, lacking = ""] = /Providers without an API key or login: (.*)\.$/.exec(failed!.message) ?? [];
      for (const provider of ["github-copilot", "openai-codex"]) assert.ok(!lacking.split(", ").includes(provider), `${provider} in: ${lacking}`);
    });
    output = run.all();
  } finally {
    for (const dir of [piDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(output.length > 0);
  for (const token of Object.values(tokens)) assert.ok(!output.includes(token), "no token on stdout or stderr");
});

test("a Claude Pro/Max token in the environment or stored as an API key is never used, the prompt says so, and it appears nowhere", async () => {
  // Pi would send it with Claude Code's identity (Hallpass 042 D-042-6). No model is offered, so no
  // request is ever made with it: the prompt fails before any model is called.
  const token = "sk-ant-oat01-usher-prompt-check-8e3b5d2a1c";
  const piDir = piDirWith({ anthropic: { type: "api_key", key: `${token}-stored` } });
  const cwd = tempDir("cred-cwd-7");
  try {
    const run = await withBin({ PI_CODING_AGENT_DIR: piDir, ANTHROPIC_OAUTH_TOKEN: token, ANTHROPIC_AUTH_TOKEN: `${token}-bearer` }, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      assert.deepEqual(created.configOptions, [], "no model is offered");
      const failed = (await call("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "Hello" }] })).error;
      assert.equal(failed?.code, -32603);
      assert.match(failed!.message, /No model is usable/);
      const [, refused = ""] = /Usher does not use these sign-ins: (.*?)\. Replace/.exec(failed!.message) ?? [];
      // The stored token is replaced by `usher login anthropic --replace` (#54); the environment's are not stored.
      assert.match(failed!.message, /\. Replace the stored sign-in with `usher login anthropic --replace`, or add an API key /);
      assert.match(refused, /anthropic \(a Claude Pro\/Max token stored as an API key/);
      assert.match(refused, /anthropic \(a Claude Pro\/Max token in ANTHROPIC_OAUTH_TOKEN/);
      assert.match(refused, /anthropic \(a Claude Pro\/Max token in ANTHROPIC_AUTH_TOKEN/);
    });
    assert.ok(!run.all().includes(token), "no token on stdout or stderr");
  } finally {
    for (const dir of [piDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("with a refused Claude login stored, an Anthropic API key in the environment is still used", async () => {
  const piDir = piDirWith({ anthropic: { type: "oauth", access: "sk-ant-oat01-usher-env-check-0a9b", refresh: "r", expires: IN_A_DAY } });
  const cwd = tempDir("cred-cwd-4");
  try {
    const run = await withBin({ PI_CODING_AGENT_DIR: piDir, ANTHROPIC_API_KEY: SECRET }, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      const option = created.configOptions.find((o: { category: string }) => o.category === "model");
      assert.ok(option, "a model option");
      assert.match(option.currentValue, /^anthropic\//);
    });
    assert.ok(!run.all().includes(SECRET));
  } finally {
    for (const dir of [piDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Sign in with ChatGPT stored in Pi's auth.json makes OpenAI's models selectable, and its token appears nowhere", async () => {
  const access = "usher-chatgpt-login-check-6f2d81a0c3e7";
  const piDir = piDirWith({ openai: { type: "oauth", access, refresh: `${access}-r`, expires: IN_A_DAY, clientId: "client" } });
  const cwd = tempDir("cred-cwd-5");
  try {
    const run = await withBin({ PI_CODING_AGENT_DIR: piDir }, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      const option = created.configOptions.find((o: { category: string }) => o.category === "model");
      assert.ok(option, "a model option");
      const values: string[] = option.options.map((o: { value: string }) => o.value);
      assert.ok(values.length > 0 && values.every((v) => v.startsWith("openai/")), `only OpenAI: ${values.join(", ")}`);
    });
    assert.ok(!run.all().includes(access));
  } finally {
    for (const dir of [piDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("with no credential at all, session/new succeeds with no model option and the prompt names the problem", async () => {
  const cwd = tempDir("cred-cwd-2");
  try {
    const run = await withBin({}, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      assert.deepEqual(created.configOptions, []);
      const failed = (await call("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "Hello" }] })).error;
      assert.equal(failed?.code, -32603);
      assert.match(failed!.message, /No model is usable/);
      assert.match(failed!.message, /API key or login/);
      // Names the providers that lack a login, among them the common ones.
      const [, named = ""] = /Providers without an API key or login: (.*)\.$/.exec(failed!.message) ?? [];
      for (const provider of ["anthropic", "openai", "google"]) assert.ok(named.split(", ").includes(provider), `${provider} in: ${named}`);
      assert.equal(failed!.data?.message, failed!.message);
    });
    assert.ok(!run.all().includes(SECRET));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("an auth file that cannot be stat'ed fails session/new with an error naming the file and the error code, not as no usable provider", async () => {
  const piDir = piDirWith({ anthropic: { type: "api_key", key: SECRET } });
  const authFile = path.join(piDir, "auth.json");
  const cwd = tempDir("cred-cwd-denied");
  try {
    // Only the stat fails: Pi's own read of the file would still succeed.
    const run = await withBin(
      { PI_CODING_AGENT_DIR: piDir, USHER_TEST_DENIED: "stat" },
      async (call) => {
        const failed = (await call("session/new", { cwd, mcpServers: [] })).error;
        assert.ok(failed, "session/new fails");
        assert.ok(failed.message.includes(authFile), `the file is named: ${failed.message}`);
        assert.match(failed.message, /\bEACCES\b/);
        assert.doesNotMatch(failed.message, /No model is usable|API key or login/);
      },
      new URL("./auth-file-denied.ts", import.meta.url).href,
    );
    assert.ok(!run.all().includes(SECRET), "nothing from the file");
  } finally {
    for (const dir of [piDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an auth file that becomes unreadable fails session/prompt with a message naming the file and the error code", async () => {
  const piDir = piDirWith({ anthropic: { type: "api_key", key: SECRET } });
  const authFile = path.join(piDir, "auth.json");
  const trigger = path.join(piDir, "deny-now");
  const cwd = tempDir("cred-cwd-denied-prompt");
  try {
    const run = await withBin(
      { PI_CODING_AGENT_DIR: piDir, USHER_TEST_DENIED: "stat", USHER_TEST_DENIED_WHILE: trigger },
      async (call) => {
        const { sessionId } = (await call("session/new", { cwd, mcpServers: [] })).result;
        fs.writeFileSync(trigger, "");
        const failed = (await call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hello" }] })).error;
        assert.ok(failed, "session/prompt fails");
        assert.ok(failed.message.includes(authFile), `the message names the file: ${failed.message}`);
        assert.match(failed.message, /\bEACCES\b/);
        assert.equal(failed.data?.message, failed.message);
      },
      new URL("./auth-file-denied.ts", import.meta.url).href,
    );
    assert.ok(!run.all().includes(SECRET), "nothing from the file");
  } finally {
    for (const dir of [piDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an auth file that becomes unreadable fails session/new, session/load and session/set_config_option with a message naming the file and the error code", async () => {
  const piDir = piDirWith({ anthropic: { type: "api_key", key: SECRET } });
  const authFile = path.join(piDir, "auth.json");
  const trigger = path.join(piDir, "deny-now");
  const cwd = tempDir("cred-cwd-denied-start");
  const namesTheFile = (method: string, failed: Reply["error"]) => {
    assert.ok(failed, `${method} fails`);
    assert.ok(failed.message.includes(authFile), `${method}: the message names the file: ${failed.message}`);
    assert.match(failed.message, /\bEACCES\b/);
    assert.equal(failed.data?.message, failed.message);
  };
  try {
    const run = await withBin(
      { PI_CODING_AGENT_DIR: piDir, USHER_TEST_DENIED: "stat", USHER_TEST_DENIED_WHILE: trigger },
      async (call) => {
        const created = (await call("session/new", { cwd, mcpServers: [] })).result;
        const model = created.configOptions.find((o: { category: string }) => o.category === "model");
        fs.writeFileSync(trigger, "");
        namesTheFile("session/new", (await call("session/new", { cwd, mcpServers: [] })).error);
        namesTheFile(
          "session/set_config_option",
          (await call("session/set_config_option", { sessionId: created.sessionId, configId: model.id, value: model.currentValue })).error,
        );
        namesTheFile("session/load", (await call("session/load", { sessionId: created.sessionId, cwd, mcpServers: [] })).error);
      },
      new URL("./auth-file-denied.ts", import.meta.url).href,
    );
    assert.ok(!run.all().includes(SECRET), "nothing from the file");
  } finally {
    for (const dir of [piDir, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a new session's default model comes from Usher's table: the first provider with a key, in a fixed order", async () => {
  const cwd = tempDir("cred-cwd-6");
  const current = async (env: Record<string, string>) => {
    let value = "";
    await withBin(env, async (call) => {
      const created = (await call("session/new", { cwd, mcpServers: [] })).result;
      value = created.configOptions.find((o: { category: string }) => o.category === "model")?.currentValue;
    });
    return value;
  };
  try {
    assert.equal(await current({ ANTHROPIC_API_KEY: SECRET }), "anthropic/claude-sonnet-5-5");
    assert.equal(await current({ OPENAI_API_KEY: SECRET }), "openai/gpt-6.1-sol");
    assert.equal(await current({ OPENAI_API_KEY: SECRET, ANTHROPIC_API_KEY: SECRET }), "anthropic/claude-sonnet-5-5", "anthropic comes first");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("the per-model credential error says what Usher does not use, for a stored sign-in and for ANTHROPIC_OAUTH_TOKEN, advises the command that would succeed, and carries no value", async () => {
  // The branch for a session whose model's provider has no credential Usher uses (not "No model is
  // usable"): reached in process, with Usher's model runtime over a temporary Pi directory.
  const token = "sk-ant-oat01-usher-wording-check-4d7a90c3e1";
  const reason = "which Anthropic does not allow in third-party tools";
  const piDir = piDirWith({});
  const saved = { dir: process.env.PI_CODING_AGENT_DIR, token: process.env.ANTHROPIC_OAUTH_TOKEN };
  const problem = async () => {
    const { runtime, credentials } = await openUsherModels();
    const model = runtime.getModel("anthropic", "claude-sonnet-5-5");
    assert.ok(model, "an Anthropic model is in the catalog");
    return credentialProblem(runtime, model, await credentials.refusedSignIns());
  };
  // A stored sign-in is left in place by `usher login anthropic` without --replace (#54); a token in
  // the environment is not stored, so adding a key is what succeeds.
  const sentence = (what: string, advice: string) =>
    `No API key or login found for provider anthropic (model anthropic/claude-sonnet-5-5). Usher does not use ${what}, ${reason}; an API key is needed. ${advice}, or choose another model.`;
  const add = "Add an API key for anthropic with `usher login <provider>` (or Sign in with ChatGPT: `usher login openai-chatgpt`)";
  try {
    process.env.PI_CODING_AGENT_DIR = piDir;
    delete process.env.ANTHROPIC_OAUTH_TOKEN;

    // Stored: a Claude Pro/Max sign-in in Pi's auth file.
    fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: token, refresh: `${token}-r`, expires: IN_A_DAY } }));
    const stored = await problem();
    assert.equal(stored, sentence("a Claude Pro/Max sign-in", "Replace it with `usher login anthropic --replace`"));

    // Environment: only ANTHROPIC_OAUTH_TOKEN, nothing stored.
    fs.writeFileSync(path.join(piDir, "auth.json"), "{}");
    process.env.ANTHROPIC_OAUTH_TOKEN = token;
    const fromEnv = await problem();
    assert.equal(fromEnv, sentence("a Claude Pro/Max token in ANTHROPIC_OAUTH_TOKEN", add));

    for (const message of [stored, fromEnv]) assert.ok(!message?.includes(token), "no token in the error");
  } finally {
    for (const [name, value] of [["PI_CODING_AGENT_DIR", saved.dir], ["ANTHROPIC_OAUTH_TOKEN", saved.token]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(piDir, { recursive: true, force: true });
  }
});

test("with no model chosen, a key stored as a command is named with how to replace it for each provider `usher login` accepts, and nothing is echoed", async () => {
  // The branch reached when the only credential is a command key (the session has Pi's placeholder
  // model), in `usher code` and ACP alike. "usher-custom" is no provider of Usher's, so the login
  // command would fail there: only the reason is named.
  const piDir = piDirWith({
    openai: { type: "api_key", key: "!echo usher-test-not-run" },
    "usher-custom": { type: "api_key", key: "!echo usher-test-not-run-either" },
  });
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = piDir;
    const { runtime, credentials } = await openUsherModels();
    const problem = await credentialProblem(runtime, undefined, await credentials.refusedSignIns());
    assert.match(problem ?? "", /^No model is usable: no provider has an API key or login\./);
    assert.match(problem ?? "", /openai \(an API key stored as a command, which Usher does not run\); usher-custom \(an API key stored as a command, which Usher does not run\)/);
    assert.match(problem ?? "", /Replace the stored command with `usher login openai --replace`/);
    assert.doesNotMatch(problem ?? "", /usher login usher-custom/);
    assert.equal(problem?.match(/--replace/g)?.length, 2, "openai's, and Sign in with ChatGPT's (#54)");
    assert.ok(!problem?.includes("usher-test-not-run"), "the command is not echoed");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    fs.rmSync(piDir, { recursive: true, force: true });
  }
});

test("with an openai entry held, the advice names Sign in with ChatGPT with --replace, never the bare command that would fail (#54)", async () => {
  // `usher login openai-chatgpt` exits 1 ("Usher will not replace it") while Pi's auth file holds a
  // refused openai entry; only the --replace form succeeds.
  const piDir = piDirWith({ openai: { type: "api_key", key: "!echo x" } });
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = piDir;
    const { runtime, credentials } = await openUsherModels();
    const refused = await credentials.refusedSignIns();
    const model = runtime.getModel("anthropic", "claude-sonnet-5-5");
    assert.ok(model, "Pi lists anthropic/claude-sonnet-5-5");
    for (const problem of [await credentialProblem(runtime, undefined, refused), await credentialProblem(runtime, model, refused, { fromInside: true })]) {
      assert.match(problem ?? "", /Sign in with ChatGPT: `usher login openai-chatgpt --replace`/);
      assert.doesNotMatch(problem ?? "", /`usher login openai-chatgpt`/);
    }
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    fs.rmSync(piDir, { recursive: true, force: true });
  }
});

test("the per-model credential error for a key stored as a command says to replace it with --replace, not to add a key, and never echoes the command", async () => {
  // The same text reaches ACP clients (adapter.ts runTurn) and the terminal (explainMissingKey).
  const piDir = piDirWith({ anthropic: { type: "api_key", key: "!echo usher-test-not-run" } });
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = piDir;
    const { runtime, credentials } = await openUsherModels();
    const model = runtime.getModel("anthropic", "claude-sonnet-5-5");
    assert.ok(model, "an Anthropic model is in the catalog");
    const problem = await credentialProblem(runtime, model, await credentials.refusedSignIns());
    assert.equal(
      problem,
      "No API key or login found for provider anthropic (model anthropic/claude-sonnet-5-5). Usher does not use an API key stored as a command, which Usher does not run; an API key is needed. " +
        "Replace the stored command with `usher login anthropic --replace`, or choose another model.",
    );
    assert.ok(!problem?.includes("usher-test-not-run"), "the command is not echoed");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    fs.rmSync(piDir, { recursive: true, force: true });
  }
});

test("the per-model credential error for a key stored as a command, at a provider `usher login` refuses, names no --replace", async () => {
  // "usher-custom" is a provider an extension could register: it has no API key sign-in, so
  // `usher login usher-custom --replace` would fail.
  const piDir = piDirWith({ "usher-custom": { type: "api_key", key: "!echo usher-test-not-run" } });
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = piDir;
    const { runtime, credentials } = await openUsherModels();
    runtime.registerProvider("usher-custom", {
      baseUrl: "http://127.0.0.1:9/v1",
      models: [{ id: "stub", name: "Stub", api: "openai-completions", input: ["text"], reasoning: false, contextWindow: 100_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    });
    const registered = runtime.getProvider("usher-custom")!;
    const { login: _login, ...apiKey } = registered.auth.apiKey!;
    runtime.registerNativeProvider({ ...registered, auth: { ...registered.auth, apiKey } });
    assert.equal(runtime.getProvider("usher-custom")?.auth.apiKey?.login, undefined, "no API key sign-in");
    const model = runtime.getModel("usher-custom", "stub");
    assert.ok(model);
    const problem = await credentialProblem(runtime, model, await credentials.refusedSignIns());
    assert.match(problem ?? "", /Usher does not use an API key stored as a command/);
    assert.doesNotMatch(problem ?? "", /--replace|usher login usher-custom/);
    assert.match(problem ?? "", /Replace the stored command in Pi's auth file \(auth\.json in Pi's agent directory\) with the key itself, or choose another model\.$/);
    assert.ok(!problem?.includes("usher-test-not-run"), "the command is not echoed");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    fs.rmSync(piDir, { recursive: true, force: true });
  }
});
