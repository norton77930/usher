// Signing in from inside the terminal interface (Pi's /login), at the model runtime the interface
// uses (terminal.ts: openUsherModels with signInsFromInside). Run in this process with a temporary
// Pi directory; every subscription sign-in flow is replaced by a stub that records it was called, so no
// browser opens, nothing leaves the machine and no real credential is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { AuthInteraction, LoginOptions, OAuthCredential } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { createPiSession } from "../src/adapter.ts";
import { codingProfile } from "../src/profile.ts";
import { openUsherModels, signInRefusal } from "../src/sign-ins.ts";
import { explainMissingKey } from "../src/terminal.ts";
import { tempDir } from "./harness.ts"; // importing the harness also drops credential-like variables from this process's env

process.env.PI_OFFLINE = "1";

const IN_A_DAY = Date.now() + 24 * 3600_000;
const FAKE_KEY = "sk-ant-api03-usher-test-not-a-key";

/** The subscription sign-in flows that were started, by provider. */
let flowsStarted: string[] = [];
/** The options each started flow was given, in order. */
let flowOptions: Array<LoginOptions | undefined> = [];
let piDir: string;
let usherDir: string;
const create = ModelRuntime.create.bind(ModelRuntime);
const setEnv: string[] = [];

beforeEach(() => {
  flowsStarted = [];
  flowOptions = [];
  piDir = tempDir("inside-pi");
  usherDir = tempDir("inside-usher");
  process.env.PI_CODING_AGENT_DIR = piDir;
  process.env.USHER_HOME = usherDir;
  // Every provider's subscription sign-in is a recording stub, put in place before Usher's rules apply.
  ModelRuntime.create = async (...args: Parameters<typeof create>) => {
    const runtime = await create(...args);
    for (const provider of runtime.getProviders()) {
      const oauth = provider.auth.oauth;
      if (!oauth) continue;
      const login = async (_interaction: unknown, options?: LoginOptions): Promise<OAuthCredential> => {
        flowsStarted.push(provider.id);
        flowOptions.push(options);
        return { type: "oauth", access: `fake-${provider.id}-access`, refresh: `fake-${provider.id}-refresh`, expires: IN_A_DAY };
      };
      runtime.registerNativeProvider({ ...provider, auth: { ...provider.auth, oauth: { ...oauth, login } } });
    }
    return runtime;
  };
});

afterEach(() => {
  ModelRuntime.create = create;
  for (const name of setEnv.splice(0)) delete process.env[name];
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.USHER_HOME;
  fs.rmSync(piDir, { recursive: true, force: true });
  fs.rmSync(usherDir, { recursive: true, force: true });
});

/** Answers every prompt of a sign-in with `answer`, and counts them. */
function interaction(answer = FAKE_KEY): AuthInteraction & { prompts: number } {
  const result = {
    prompts: 0,
    prompt: async () => {
      result.prompts++;
      return answer;
    },
    notify: () => undefined,
  };
  return result;
}

/** The providers Pi's auth file holds an entry for. */
function stored(): string[] {
  const file = path.join(piDir, "auth.json");
  return fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, "utf8") || "{}")).sort() : [];
}

test("the interface offers subscription sign-in only where Usher uses it, and API keys as before", async () => {
  const { runtime } = await openUsherModels({ signInsFromInside: true });
  const providers = runtime.getProviders();
  const offered = (type: "oauth" | "api_key") =>
    providers.filter((p) => (type === "oauth" ? p.auth.oauth : p.auth.apiKey)).map((p) => p.id);

  // The same rule `usher login` and the credential store apply decides it.
  assert.deepEqual(offered("oauth"), providers.filter((p) => p.auth.oauth && signInRefusal(p.id, "oauth") === undefined).map((p) => p.id));
  assert.deepEqual(offered("oauth"), ["openai"], "Sign in with ChatGPT only");
  for (const id of ["anthropic", "openrouter", "radius", "xai", "kimi-coding", "meta", "openai"]) {
    assert.equal(typeof runtime.getProvider(id)?.auth.apiKey?.login, "function", `${id}'s API key sign-in stays`);
  }
  assert.deepEqual(runtime.getProvider("openai-codex")?.auth, {}, "the Codex CLI sign-in was its only one");
});

test("a sign-in to a refused provider through the interface's runtime is refused before any flow starts, and nothing is stored", async () => {
  const { runtime } = await openUsherModels({ signInsFromInside: true });
  const refused: Array<[string, "oauth" | "api_key", RegExp]> = [
    ["anthropic", "oauth", /^Usher does not use a Claude Pro\/Max sign-in, which Anthropic does not allow in third-party tools\.$/],
    ["openai-codex", "oauth", /^Usher does not use a Codex CLI sign-in/],
    ["xai", "oauth", /^Usher does not use an xAI subscription sign-in/],
    ["radius", "oauth", /^Usher does not use a radius subscription sign-in/],
    ["github-copilot", "api_key", /^Usher does not sign in to github-copilot: GitHub Copilot requests present Visual Studio Code's identity/],
    ["github-copilot", "oauth", /^Usher does not sign in to github-copilot:/],
  ];
  for (const [providerId, type, message] of refused) {
    const asked = interaction();
    await assert.rejects(runtime.login(providerId, type, asked), { message }, `${providerId} ${type}`);
    assert.equal(asked.prompts, 0, `${providerId} ${type}: nothing was asked`);
  }
  // GitHub Copilot's API key entry ends in the same refusal when Pi calls its sign-in directly.
  await assert.rejects(
    async () => runtime.getProvider("github-copilot")!.auth.apiKey!.login!(interaction() as AuthInteraction & { signal: AbortSignal }),
    { message: /^Usher does not sign in to github-copilot:/ },
  );
  await runtime.settleCredentialWrites();
  assert.deepEqual(flowsStarted, [], "no subscription sign-in flow ran");
  assert.deepEqual(stored(), [], "the sign-in file holds no entry");

  // Sign-ins Usher uses still go through: an API key, and Sign in with ChatGPT (its stub).
  await runtime.login("anthropic", "api_key", interaction());
  await runtime.login("openai", "oauth", interaction());
  await runtime.settleCredentialWrites();
  assert.deepEqual(flowsStarted, ["openai"]);
  assert.deepEqual(stored(), ["anthropic", "openai"]);
});

test("an API key given as a command (a value starting with !) is refused at /login with the reason; nothing is written or run", async () => {
  const ran = path.join(piDir, "ran");
  const probe = path.join(piDir, "probe.cjs");
  fs.writeFileSync(probe, `require("node:fs").writeFileSync(${JSON.stringify(ran)}, ""); process.stdout.write("probe-ran");\n`);
  const command = `!node "${probe.replaceAll("\\", "/")}"`;
  const authFile = path.join(piDir, "auth.json");
  const { runtime } = await openUsherModels({ signInsFromInside: true });
  const refused = (error: Error) => {
    assert.match(error.message, /an API key stored as a command, which Usher does not run/);
    assert.match(error.message, /Store the key itself, or set anthropic's API key environment variable/);
    assert.ok(!error.message.includes(probe.replaceAll("\\", "/")), "the value is not echoed");
    return true;
  };

  // The file as opening Pi's store left it (it may create an empty one): the sign-in adds nothing.
  const snapshot = () => (fs.existsSync(authFile) ? fs.readFileSync(authFile) : undefined);
  const opened = snapshot();
  await assert.rejects(runtime.login("anthropic", "api_key", interaction(command)), refused);
  await runtime.settleCredentialWrites();
  assert.deepEqual(snapshot(), opened, "nothing was written");

  // An auth file holding another provider's key: read back byte for byte unchanged.
  fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "fake-openai-key-1234" } }, null, 2));
  const before = fs.readFileSync(authFile);
  await assert.rejects(runtime.login("anthropic", "api_key", interaction(command)), refused);
  await runtime.settleCredentialWrites();
  assert.deepEqual(fs.readFileSync(authFile), before, "the auth file is unchanged");
  assert.equal(fs.existsSync(ran), false, "the command never ran");
});

test("/login over a key stored as a command is refused and says to run usher login --replace; the stored command is left as it was", async () => {
  const authFile = path.join(piDir, "auth.json");
  fs.writeFileSync(authFile, JSON.stringify({ anthropic: { type: "api_key", key: "!echo usher-test-not-run" } }));
  const before = fs.readFileSync(authFile);
  const { runtime } = await openUsherModels({ signInsFromInside: true });
  await assert.rejects(runtime.login("anthropic", "api_key", interaction()), (error: Error) => {
    assert.match(error.message, /an API key stored as a command, which Usher does not run/);
    assert.match(error.message, /`usher login anthropic --replace`/);
    return true;
  });
  await runtime.settleCredentialWrites();
  assert.deepEqual(fs.readFileSync(authFile), before, "the auth file is unchanged");
});

test("/login → Sign in with ChatGPT over a key stored as a command for openai advises usher login openai-chatgpt --replace", async () => {
  const authFile = path.join(piDir, "auth.json");
  fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "!echo usher-test-not-run" } }));
  const before = fs.readFileSync(authFile);
  const { runtime } = await openUsherModels({ signInsFromInside: true });
  await assert.rejects(runtime.login("openai", "oauth", interaction()), (error: Error) => {
    assert.match(error.message, /belongs to another tool/);
    assert.match(error.message, /To replace it, run `usher login openai-chatgpt --replace`\./);
    assert.doesNotMatch(error.message, /usher login openai --replace/);
    return true;
  });
  await runtime.settleCredentialWrites();
  assert.deepEqual(fs.readFileSync(authFile), before, "the auth file is unchanged");
});

test("Sign in with ChatGPT from inside the interface presents what usher login presents: Usher's name and Usher's device id", async () => {
  // Usher's device id file, as `usher login openai-chatgpt` left it.
  const usherId = "0f8e5d2c-4b7a-4c1e-9d3f-2a6b8c0e1f47";
  fs.writeFileSync(path.join(usherDir, "device-id"), `${usherId}\n`);
  const { runtime } = await openUsherModels({ signInsFromInside: true });
  // As Pi's /login calls it: a device id from Pi's own settings, and no agent name.
  await runtime.login("openai", "oauth", interaction(), { getDeviceId: () => "11111111-2222-4333-8444-555555555555" });
  assert.deepEqual(flowsStarted, ["openai"]);
  const [options] = flowOptions;
  assert.equal(options?.agentName, "Usher");
  assert.equal(options?.getDeviceId?.(), usherId);

  // With no device id file yet, the one created is Usher's, kept for `usher login` too.
  fs.rmSync(path.join(usherDir, "device-id"));
  await runtime.login("openai", "oauth", interaction());
  const created = flowOptions[1]?.getDeviceId?.();
  assert.match(created ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(fs.readFileSync(path.join(usherDir, "device-id"), "utf8").trim(), created);
  assert.equal(flowOptions[1]?.agentName, "Usher");
});

test("the interface's model list holds only the models of usable providers", async () => {
  fs.writeFileSync(
    path.join(piDir, "auth.json"),
    JSON.stringify({
      anthropic: { type: "api_key", key: FAKE_KEY },
      "openai-codex": { type: "oauth", access: "fake-codex-access", refresh: "fake-codex-refresh", expires: IN_A_DAY },
      xai: { type: "oauth", access: "fake-xai-access", refresh: "fake-xai-refresh", expires: IN_A_DAY },
    }),
  );
  // A GitHub token where Pi's GitHub Copilot provider looks for one.
  for (const name of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
    process.env[name] = "fake-github-token-for-usher-test";
    setEnv.push(name);
  }
  const { runtime } = await openUsherModels({ signInsFromInside: true });
  const available = runtime.getAvailableSnapshot();
  assert.ok(available.length > 0);
  assert.deepEqual([...new Set(available.map((model) => model.provider))], ["anthropic"]);
});

/** A real Pi session on anthropic's first model, as the interface builds one, over the interface's runtime. */
async function sessionOn(models: Awaited<ReturnType<typeof openUsherModels>>) {
  const cwd = tempDir("inside-cwd");
  const model = models.runtime.getModels("anthropic")[0];
  assert.ok(model, "anthropic has a model");
  const session = await createPiSession({ profile: codingProfile, agentDir: piDir }, models.runtime, cwd, [], { sessionManager: SessionManager.inMemory(), model }, { bind: false });
  return { session, cwd };
}

test("a prompt to a model whose only key is stored as a command shows Usher's reason and how to replace it, not Pi's", async (t) => {
  fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "!echo usher-test-not-run" } }));
  const models = await openUsherModels({ signInsFromInside: true });
  const { session, cwd } = await sessionOn(models);
  t.after(() => {
    session.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Pi's own error, which is what the user saw.
  await assert.rejects(session.prompt("Hi"), { message: /^No API key found for anthropic/ });

  explainMissingKey(session, models.runtime, models.credentials);
  await assert.rejects(session.prompt("Hi"), (error: Error) => {
    assert.match(error.message, /an API key stored as a command, which Usher does not run/);
    assert.match(error.message, /Replace the stored command with `usher login anthropic --replace`/);
    assert.equal(error.message.match(/--replace/g)?.length, 1, "the advice is given once, by credentialProblem");
    assert.doesNotMatch(error.message, /No API key found|\/login|providers\.md|Add an API key/);
    assert.ok(!error.message.includes("usher-test-not-run"), "the value is not echoed");
    return true;
  });
});

test("a prompt in a session with no model, whose only key is stored as a command, says how to replace it", async (t) => {
  fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "!echo usher-test-not-run" } }));
  const models = await openUsherModels({ signInsFromInside: true });
  const cwd = tempDir("inside-cwd");
  const session = await createPiSession({ profile: codingProfile, agentDir: piDir }, models.runtime, cwd, [], { sessionManager: SessionManager.inMemory(), model: undefined }, { bind: false });
  t.after(() => {
    session.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  explainMissingKey(session, models.runtime, models.credentials);
  await assert.rejects(session.prompt("Hi"), (error: Error) => {
    assert.match(error.message, /^No model is usable/);
    assert.match(error.message, /Replace the stored command with `usher login anthropic --replace`/);
    assert.ok(!error.message.includes("usher-test-not-run"), "the value is not echoed");
    return true;
  });
});

const CLAUDE_SIGN_IN = { type: "oauth", access: "sk-ant-oat01-usher-test-not-a-token", refresh: "fake-refresh", expires: IN_A_DAY };

test("a prompt to anthropic over a stored Claude Pro/Max sign-in names the command that replaces it, not /login or usher login <provider>", async (t) => {
  fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ anthropic: CLAUDE_SIGN_IN }));
  const models = await openUsherModels({ signInsFromInside: true });
  const { session, cwd } = await sessionOn(models);
  t.after(() => {
    session.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  explainMissingKey(session, models.runtime, models.credentials);
  await assert.rejects(session.prompt("Hi"), (error: Error) => {
    assert.match(error.message, /Usher does not use a Claude Pro\/Max sign-in/);
    assert.match(error.message, /Replace it with `usher login anthropic --replace`/);
    assert.doesNotMatch(error.message, /\/login or|usher login <provider>/);
    assert.ok(!error.message.includes(CLAUDE_SIGN_IN.access), "the token is not echoed");
    return true;
  });
});

test("a prompt to a provider whose stored sign-in no Usher sign-in can replace names no command", async (t) => {
  fs.writeFileSync(
    path.join(piDir, "auth.json"),
    JSON.stringify({ "openai-codex": { type: "oauth", access: "fake-codex-access", refresh: "fake-codex-refresh", expires: IN_A_DAY, accountId: "acct" } }),
  );
  const models = await openUsherModels({ signInsFromInside: true });
  const cwd = tempDir("inside-cwd");
  const model = models.runtime.getModels("openai-codex")[0];
  assert.ok(model, "openai-codex has a model");
  const session = await createPiSession({ profile: codingProfile, agentDir: piDir }, models.runtime, cwd, [], { sessionManager: SessionManager.inMemory(), model }, { bind: false });
  t.after(() => {
    session.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  explainMissingKey(session, models.runtime, models.credentials);
  await assert.rejects(session.prompt("Hi"), (error: Error) => {
    assert.match(error.message, /Usher does not use a Codex CLI sign-in/);
    assert.doesNotMatch(error.message, /\/login or|usher login <provider>|usher login openai-codex/);
    return true;
  });
});

test("a prompt in a session with no model, over a stored Claude Pro/Max sign-in, names the command that replaces it", async (t) => {
  fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ anthropic: CLAUDE_SIGN_IN }));
  const models = await openUsherModels({ signInsFromInside: true });
  const cwd = tempDir("inside-cwd");
  const session = await createPiSession({ profile: codingProfile, agentDir: piDir }, models.runtime, cwd, [], { sessionManager: SessionManager.inMemory(), model: undefined }, { bind: false });
  t.after(() => {
    session.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  explainMissingKey(session, models.runtime, models.credentials);
  await assert.rejects(session.prompt("Hi"), (error: Error) => {
    assert.match(error.message, /^No model is usable/);
    assert.match(error.message, /Replace the stored sign-in with `usher login anthropic --replace`/);
    return true;
  });
});

test("when Usher cannot work out why a key is missing, the error Pi raised is the one thrown", async (t) => {
  const models = await openUsherModels({ signInsFromInside: true });
  const { session, cwd } = await sessionOn(models);
  t.after(() => {
    session.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const piError = new Error("No API key found for anthropic: Pi's own words");
  const failing = { model: session.model, prompt: async () => Promise.reject(piError) };
  explainMissingKey(failing as never, models.runtime, {
    refusedSignIns: async () => {
      throw new Error("the auth file could not be read");
    },
  });
  await assert.rejects(failing.prompt(), (error) => error === piError);

  const credentialsThrow = { model: session.model, prompt: async () => Promise.reject(piError) };
  // A runtime that fails when asked (here, one with none of Pi's methods).
  explainMissingKey(credentialsThrow as never, {} as typeof models.runtime, models.credentials);
  await assert.rejects(credentialsThrow.prompt(), (error) => error === piError);
});

test("a missing key with nothing stored keeps the reason Usher gives,and an error that is not about a key is left as it is", async (t) => {
  const models = await openUsherModels({ signInsFromInside: true });
  const { session, cwd } = await sessionOn(models);
  t.after(() => {
    session.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  explainMissingKey(session, models.runtime, models.credentials);
  await assert.rejects(session.prompt("Hi"), (error: Error) => {
    assert.match(error.message, /No sign-in found for provider anthropic/);
    assert.match(error.message, /Add an API key for anthropic with \/login or `usher login <provider>`/, "inside usher code, /login signs in too");
    assert.doesNotMatch(error.message, /--replace/, "nothing stored, nothing to replace");
    return true;
  });

  const other = { prompt: async () => Promise.reject(new Error("boom")) };
  explainMissingKey(other as never, models.runtime, models.credentials);
  await assert.rejects(other.prompt(), { message: "boom" });
});
