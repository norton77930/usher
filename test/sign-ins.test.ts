// The sign-in rule (Hallpass 042 D-042-6) at the credential store Usher's model runtime reads:
// refused credentials are invisible to Pi, never refreshed, never written. Fake values only.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { InMemoryCredentialStore, type Credential } from "@earendil-works/pi-ai";
import { piAuthStorageModule, piConfigValueModule } from "../src/pi-internals.ts";
import { authFileCredentials, COMMAND_KEY_REASON, credentialRefusal, openUsherModels, signInRefusal, UsherCredentialStore } from "../src/sign-ins.ts";
import { tempDir } from "./harness.ts";

/** Pi's test of a key stored as a command, which Usher's store is given. */
const { isCommandConfigValue: isCommand } = await piConfigValueModule();
const IN_AN_HOUR = Date.now() + 3600_000;
const oauth = (access: string): Credential => ({ type: "oauth", access, refresh: `${access}-refresh`, expires: IN_AN_HOUR });

async function storeWith(entries: Record<string, Credential>) {
  const inner = new InMemoryCredentialStore();
  for (const [providerId, credential] of Object.entries(entries)) await inner.modify(providerId, async () => credential);
  return { inner, store: new UsherCredentialStore(inner, { isCommand }) };
}

test("API keys, and OpenAI's Sign in with ChatGPT, are used; other subscription sign-ins and GitHub Copilot are refused", () => {
  assert.equal(signInRefusal("anthropic", "api_key"), undefined);
  assert.equal(signInRefusal("xai", "api_key"), undefined);
  assert.equal(signInRefusal("openai", "oauth"), undefined);
  assert.match(signInRefusal("anthropic", "oauth") ?? "", /Claude Pro\/Max/);
  assert.match(signInRefusal("openai-codex", "oauth") ?? "", /Codex CLI/);
  assert.match(signInRefusal("xai", "oauth") ?? "", /xAI subscription/);
  assert.match(signInRefusal("kimi-coding", "oauth") ?? "", /not been checked/);
  assert.match(signInRefusal("github-copilot", "oauth") ?? "", /Visual Studio Code/);
  assert.match(signInRefusal("github-copilot", "api_key") ?? "", /Visual Studio Code/);
});

test("the store hides refused credentials from read and list, and names them only by provider and reason", async () => {
  const { store } = await storeWith({
    anthropic: oauth("sk-ant-oat01-fake-access-1111"),
    "openai-codex": oauth("fake-codex-access-2222"),
    openai: oauth("fake-chatgpt-access-3333"),
    google: { type: "api_key", key: "fake-google-key-4444" },
  });
  assert.equal(await store.read("anthropic"), undefined);
  assert.equal(await store.read("openai-codex"), undefined);
  assert.equal((await store.read("openai"))?.type, "oauth");
  assert.equal((await store.read("google"))?.type, "api_key");
  assert.deepEqual((await store.list()).map((e) => e.providerId).sort(), ["google", "openai"]);

  const refused = await store.refusedSignIns();
  assert.deepEqual(refused.map((r) => r.providerId).sort(), ["anthropic", "openai-codex"]);
  assert.ok(!JSON.stringify(refused).includes("fake"), "no credential value in the refusals");
});

test("an API key that is a Claude Pro/Max token is hidden like a Claude sign-in, and is never stored", async () => {
  const token = "sk-ant-oat01-fake-key-9999";
  assert.match(credentialRefusal("anthropic", { type: "api_key", key: token }, isCommand) ?? "", /Claude Pro\/Max token stored as an API key/);
  assert.equal(credentialRefusal("anthropic", { type: "api_key", key: "sk-ant-api03-fake" }, isCommand), undefined);
  const { inner, store } = await storeWith({ anthropic: { type: "api_key", key: token }, google: { type: "api_key", key: "fake-google-key" } });
  assert.equal(await store.read("anthropic"), undefined);
  assert.deepEqual((await store.list()).map((e) => e.providerId), ["google"]);
  const refused = await store.refusedSignIns();
  assert.deepEqual(refused.map((r) => r.providerId), ["anthropic"]);
  assert.ok(!JSON.stringify(refused).includes(token), "no token in the refusals");
  await assert.rejects(store.modify("openrouter", async () => ({ type: "api_key", key: token })), (error: Error) => !error.message.includes(token));
  assert.equal(await inner.read("openrouter"), undefined);
});

test("a refused credential is never handed to Pi's write path (a refresh sees none) and stays as it was", async () => {
  const stored = oauth("sk-ant-oat01-fake-access-5555");
  const { inner, store } = await storeWith({ anthropic: stored });
  let seen: Credential | undefined | "not called" = "not called";
  const post = await store.modify("anthropic", async (current) => {
    seen = current;
    return undefined;
  });
  assert.equal(seen, undefined, "the write path saw no credential");
  assert.equal(post, undefined, "and got none back");
  assert.deepEqual(await inner.read("anthropic"), stored, "the stored credential is left alone");
});

test("deleting a Sign-in Usher does not use throws and leaves the entry, as a write does; one Usher uses is deleted", async () => {
  const claude = oauth("sk-ant-oat01-fake-access-5555");
  const { inner, store } = await storeWith({ anthropic: claude, google: { type: "api_key", key: "fake-google-key-6666" } });
  await assert.rejects(store.delete("anthropic"), (error: Error) => {
    assert.match(error.message, /Usher does not remove the sign-in stored for anthropic \(a Claude Pro\/Max sign-in.*\): it belongs to another tool/);
    assert.ok(!error.message.includes("fake"), "no credential value in the message");
    return true;
  });
  assert.deepEqual(await inner.read("anthropic"), claude, "the entry stays");
  await store.delete("google");
  assert.equal(await inner.read("google"), undefined);
});

test("deleting a key stored as a command in Pi's auth file throws, and the file keeps it", async (t) => {
  const { credentials, authFile } = await authFileStore(t, (command) => command);
  const before = fs.readFileSync(authFile);
  await assert.rejects(credentials.delete("openai"), /Usher does not remove the sign-in stored for openai \(an API key stored as a command, which Usher does not run\)/);
  assert.deepEqual(fs.readFileSync(authFile), before, "read back byte for byte unchanged");
});

test("a write of a refused kind fails and stores nothing; an API key replaces a refused sign-in only when allowed", async () => {
  const claude = oauth("sk-ant-oat01-fake-access-6666");
  const { inner, store } = await storeWith({ anthropic: claude });
  await assert.rejects(store.modify("xai", async () => oauth("fake-xai-access-7777")), /Usher does not store an xAI subscription sign-in/);
  assert.equal(await inner.read("xai"), undefined);

  // The Claude sign-in belongs to another tool sharing Pi's auth file.
  assert.match((await store.storedRefusal("anthropic")) ?? "", /Claude Pro\/Max/);
  const key: Credential = { type: "api_key", key: "sk-ant-api03-fake-key-8888" };
  await assert.rejects(store.modify("anthropic", async () => key), /does not replace the sign-in stored for anthropic \(a Claude Pro\/Max sign-in.*\): it belongs to another tool/);
  assert.deepEqual(await inner.read("anthropic"), claude, "left as it was");

  store.allowReplacing("anthropic");
  assert.deepEqual(await store.modify("anthropic", async () => key), key);
  assert.deepEqual(await inner.read("anthropic"), key);
  assert.equal(await store.storedRefusal("anthropic"), undefined);
});


/**
 * Usher's store over a Pi auth file in a temporary agent directory holding `openai` as `key`, and a
 * key stored as a command whose run would leave `ran` behind (a script any shell starts with node).
 */
async function authFileStore(t: TestContext, key: (probe: string) => string, options: { readOnly?: boolean } = {}) {
  const agentDir = tempDir("auth-file");
  const before = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const ran = path.join(agentDir, "ran");
  const probe = path.join(agentDir, "probe.cjs");
  fs.writeFileSync(probe, `require("node:fs").writeFileSync(${JSON.stringify(ran)}, ""); process.stdout.write("probe-ran");\n`);
  const authFile = path.join(agentDir, "auth.json");
  fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: key(`!node "${probe.replaceAll("\\", "/")}"`) } }));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const { credentials, runtime } = await openUsherModels({ refreshOnCreate: false, readOnly: options.readOnly });
  return { credentials, runtime, authFile, ran: () => fs.existsSync(ran) };
}

test("an API key stored as a command is refused with a reason and never run, on every platform", async (t) => {
  const { credentials, authFile, ran } = await authFileStore(t, (command) => command);
  const credential = await credentials.read("openai");
  assert.deepEqual(credential, { type: "api_key", key: undefined }, "left unresolved, as a failing command leaves it");
  assert.deepEqual(await credentials.refusedSignIns(), [{ providerId: "openai", kind: "command-key", reason: COMMAND_KEY_REASON }]);
  assert.equal(ran(), false, "the command never ran");

  // The probe shows a run: Pi's own store runs the command to read the key.
  const { AuthStorage } = await piAuthStorageModule("AuthStorage");
  assert.equal((await AuthStorage.create(authFile).read("openai"))?.key, "probe-ran");
  assert.equal(ran(), true);
});

test("a damaged auth file does not let a command key stored before it run (Pi's last snapshot holds it)", async (t) => {
  const { credentials, authFile, ran } = await authFileStore(t, (command) => command);
  assert.equal((await credentials.read("openai"))?.key, undefined);
  fs.writeFileSync(authFile, "{");
  assert.equal((await credentials.read("openai"))?.key, undefined);
  assert.deepEqual(await credentials.refusedSignIns(), [{ providerId: "openai", kind: "command-key", reason: COMMAND_KEY_REASON }]);
  assert.equal(ran(), false, "the command never ran");
});

test("a plain API key in the auth file still resolves", async (t) => {
  const { credentials, ran } = await authFileStore(t, () => "fake-openai-key-1234");
  assert.deepEqual(await credentials.read("openai"), { type: "api_key", key: "fake-openai-key-1234" });
  assert.deepEqual(await credentials.refusedSignIns(), []);
  assert.equal(ran(), false);
});

test("a read while another process writes the auth file (holding Pi's lock) waits for the write", async (t) => {
  const { credentials, authFile } = await authFileStore(t, () => "fake-openai-key-1234");
  assert.equal((await credentials.read("openai"))?.key, "fake-openai-key-1234");
  // A writer as Pi's: it holds the auth file's lock across a truncate, then a write.
  const lock = `${authFile}.lock`;
  fs.mkdirSync(lock);
  fs.writeFileSync(authFile, "");
  let settled = false;
  const reading = credentials.read("openai", { signal: AbortSignal.timeout(10_000) }).finally(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(settled, false, "the read waits while the lock is held");
  fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "fake-openai-key-5678" } }));
  fs.rmdirSync(lock);
  assert.deepEqual(await reading, { type: "api_key", key: "fake-openai-key-5678" }, "the written credential, not the truncated file");
});

test("a damaged auth file fails a read that can be cancelled, and leaves the last credentials for one that cannot", async (t) => {
  const { credentials, authFile } = await authFileStore(t, () => "fake-openai-key-1234");
  assert.equal((await credentials.read("openai"))?.key, "fake-openai-key-1234");
  fs.writeFileSync(authFile, "{");
  await assert.rejects(credentials.read("openai", { signal: AbortSignal.timeout(10_000) }), { name: "AuthFileError" });
  assert.equal((await credentials.read("openai"))?.key, "fake-openai-key-1234");
});

test("a read after Usher's own write sees what was written", async (t) => {
  const { credentials } = await authFileStore(t, () => "fake-openai-key-1234");
  assert.equal((await credentials.read("openai"))?.key, "fake-openai-key-1234");
  await credentials.modify("openai", async () => ({ type: "api_key", key: "fake-openai-key-5678" }));
  assert.equal((await credentials.read("openai"))?.key, "fake-openai-key-5678");
});

/**
 * Count the waits on Pi's auth-file lock: every load of the file and every write takes it through
 * Pi's FileAuthStorageBackend.withLockAsync, whoever calls it. `afterEach` runs once each wait
 * ends, as another tool writing the file between two reads. `started` holds each wait's promise.
 */
async function lockWaits(t: TestContext, afterEach: () => void = () => undefined) {
  const { FileAuthStorageBackend } = await piAuthStorageModule("FileAuthStorageBackend");
  const original = FileAuthStorageBackend.prototype.withLockAsync;
  let firstStarted = () => undefined as void;
  const counted = { waits: 0, started: [] as Promise<unknown>[], firstStarted: new Promise<void>((resolve) => (firstStarted = resolve)) };
  t.mock.method(FileAuthStorageBackend.prototype, "withLockAsync", function (this: unknown, ...args: unknown[]) {
    counted.waits++;
    const wait = (original as (...a: unknown[]) => Promise<unknown>).apply(this, args).finally(afterEach);
    counted.started.push(wait);
    firstStarted();
    return wait;
  });
  return counted;
}

/**
 * Usher's store over a Pi auth file holding `entries` in a temporary directory, with no model
 * runtime: a runtime reads in the background, which would add lock waits of its own.
 */
async function bareAuthFileStore(t: TestContext, entries: Record<string, Credential>, options: { readOnly?: boolean } = {}) {
  const dir = tempDir("bare-auth-file");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authFile = path.join(dir, "auth.json");
  fs.writeFileSync(authFile, JSON.stringify(entries));
  return { credentials: await authFileCredentials(authFile, options), authFile };
}

const FAKE_KEY: Credential = { type: "api_key", key: "fake-openai-key-1234" };

test("a delete checks the entry it deletes under the same hold of Pi's lock: one another tool stores meanwhile stays (#54)", async (t) => {
  const key: Credential = { type: "api_key", key: "sk-ant-api03-fake-key-1234" };
  const claude = oauth("sk-ant-oat01-fake-access-1234");
  const { credentials, authFile } = await bareAuthFileStore(t, { anthropic: key });
  const stored = () => JSON.parse(fs.readFileSync(authFile, "utf8")).anthropic;
  const claudeStored = () => fs.writeFileSync(authFile, JSON.stringify({ anthropic: claude }));

  // The check reads the file under the lock, not from an earlier read.
  assert.deepEqual(await credentials.read("anthropic"), key);
  claudeStored();
  await assert.rejects(credentials.delete("anthropic"), /Usher does not remove the sign-in stored for anthropic \(a Claude Pro\/Max sign-in/);
  assert.deepEqual(stored(), claude, "the Claude sign-in stays");
  assert.equal(fs.existsSync(`${authFile}.lock`), false, "the refused delete let go of Pi's lock");

  // The Pi CLI stores a Claude sign-in as soon as a hold of the lock ends: after the delete's own,
  // so the key checked is the key deleted, and the Claude sign-in stays.
  fs.writeFileSync(authFile, JSON.stringify({ anthropic: key }));
  let armed = false;
  const waits = await lockWaits(t, () => {
    if (armed) claudeStored();
    armed = false;
  });
  armed = true;
  await credentials.delete("anthropic");
  assert.deepEqual(stored(), claude, "the Claude sign-in stored after the delete stays");
  assert.equal(waits.waits, 1, "one hold of Pi's lock");
});

test("a delete reads the auth file as a read does: a leading BOM is dropped, and content that is not an object is a damaged file", async (t) => {
  const { credentials, authFile } = await bareAuthFileStore(t, {});
  fs.writeFileSync(authFile, `\uFEFF${JSON.stringify({ openai: FAKE_KEY, google: { type: "api_key", key: "fake-google-key-7777" } })}`);
  await credentials.delete("openai");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(authFile, "utf8").replace(/^\uFEFF/, ""))), ["google"], "only the deleted entry is gone");

  for (const content of ["null", "[]", '"text"']) {
    fs.writeFileSync(authFile, content);
    await assert.rejects(credentials.delete("openai"), /Pi's auth file \(auth\.json in Pi's agent directory\) is damaged/, content);
    assert.equal(fs.readFileSync(authFile, "utf8"), content, `${content}: the file stays as it was`);
  }
});

test("one refused-Sign-in call waits on Pi's lock at most once, even when the auth file changes between its reads", async (t) => {
  const { credentials, authFile } = await bareAuthFileStore(t, { openai: FAKE_KEY, google: { type: "api_key", key: "fake-google-key-1234" } });
  let writes = 0;
  // A different length each time, so every write changes the file's revision.
  const write = () => fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: `fake-openai-key-${"5".repeat(++writes)}` } }));
  write();
  const counted = await lockWaits(t, write);
  assert.deepEqual(await credentials.refusedSignIns(), []);
  assert.equal(counted.waits, 1, "one load of the changed file, under one lock wait");
});

for (const [what, call] of [
  ["a list", (credentials: UsherCredentialStore) => credentials.list()],
  ["a stored-refusal check", (credentials: UsherCredentialStore) => credentials.storedRefusal("openai")],
] as const) {
  test(`${what} waits on Pi's lock at most once, even when the auth file changes between its reads`, async (t) => {
    const { credentials, authFile } = await bareAuthFileStore(t, { openai: FAKE_KEY, google: { type: "api_key", key: "fake-google-key-1234" } });
    let writes = 0;
    const write = () => fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: `fake-openai-key-${"5".repeat(++writes)}` } }));
    write();
    const counted = await lockWaits(t, write);
    await call(credentials);
    assert.equal(counted.waits, 1, "one load of the changed file, under one lock wait");
  });
}

test("reads that arrive together share one load of the auth file: a list, a read and a refused-Sign-in call", async (t) => {
  const { credentials, authFile } = await bareAuthFileStore(t, { openai: FAKE_KEY });
  fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "fake-openai-key-5678" } }));
  const counted = await lockWaits(t);
  const [listed, read, refused] = await Promise.all([credentials.list(), credentials.read("openai"), credentials.refusedSignIns()]);
  assert.deepEqual(listed, [{ providerId: "openai", type: "api_key" }]);
  assert.deepEqual(read, { type: "api_key", key: "fake-openai-key-5678" });
  assert.deepEqual(refused, []);
  assert.equal(counted.waits, 1, "one load, shared");
});

test("aborting a refused-Sign-in call that waits on Pi's lock rejects it at once, and its load stops waiting without taking the lock", async (t) => {
  const { credentials, authFile } = await bareAuthFileStore(t, { openai: FAKE_KEY });
  // Another tool holds the lock (as Pi's writers do) and has changed the file.
  const lock = `${authFile}.lock`;
  fs.mkdirSync(lock);
  fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "fake-openai-key-5678" } }));
  const counted = await lockWaits(t);
  const controller = new AbortController();
  const pending = credentials.refusedSignIns({ signal: controller.signal });
  await counted.firstStarted;
  controller.abort(new Error("the Session start was cancelled"));
  await assert.rejects(pending, /the Session start was cancelled/);
  assert.equal(counted.waits, 1);
  // Settled while the other tool still holds the lock: the load gave up rather than took it.
  await assert.rejects(counted.started[0], { name: "AbortError" });
  assert.ok(fs.existsSync(lock), "the other tool's lock is still in place");
  fs.rmdirSync(lock);
});

/**
 * Make fs's `method` fail on `file` with EACCES, as for a file the user is denied, for Usher and for
 * Pi's own named imports of it; restored after the test.
 */
function deny(t: TestContext, method: "statSync" | "readFileSync" | "openSync", file: string) {
  const original = fs[method] as (...args: unknown[]) => unknown;
  const same = (target: unknown) => typeof target === "string" && path.resolve(target).toLowerCase() === path.resolve(file).toLowerCase();
  const mocked = t.mock.method(fs, method, (target: unknown, ...rest: unknown[]) => {
    if (!same(target)) return original.call(fs, target, ...rest);
    const syscall = method === "statSync" ? "stat" : "open";
    throw Object.assign(new Error(`EACCES: permission denied, ${syscall} '${String(target)}'`), { code: "EACCES", errno: -13, syscall, path: target });
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

/** Asserts `error` names `file` and EACCES, and nothing the file holds. */
function namesFileAndCode(file: string) {
  return (error: Error) => {
    assert.ok(error.message.includes(file), error.message);
    assert.match(error.message, /\bEACCES\b/);
    assert.ok(!error.message.includes("fake-"), "no part of the file in the message");
    return true;
  };
}

test("a stat error on the auth file other than no such file fails every read with an error naming the file and code, never as no Sign-in", async (t) => {
  const { credentials, authFile } = await bareAuthFileStore(t, { openai: FAKE_KEY });
  deny(t, "statSync", authFile);
  await assert.rejects(credentials.read("openai"), namesFileAndCode(authFile));
  await assert.rejects(credentials.read("openai", { signal: AbortSignal.timeout(10_000) }), namesFileAndCode(authFile));
  await assert.rejects(credentials.list(), namesFileAndCode(authFile));
  await assert.rejects(credentials.refusedSignIns(), namesFileAndCode(authFile));
});

test("a read error on the auth file fails a read that cannot be cancelled too, rather than giving the last credentials", async (t) => {
  const { credentials, authFile } = await bareAuthFileStore(t, { openai: FAKE_KEY });
  assert.deepEqual(await credentials.read("openai"), FAKE_KEY);
  fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "fake-openai-key-5678" } }));
  deny(t, "readFileSync", authFile);
  await assert.rejects(credentials.read("openai"), namesFileAndCode(authFile));
  await assert.rejects(credentials.refusedSignIns({ signal: AbortSignal.timeout(10_000) }), namesFileAndCode(authFile));
});

test("read-only (usher status): a read error on the auth file is an error naming the file and code, not a damaged file", async (t) => {
  const { credentials, authFile } = await bareAuthFileStore(t, { openai: FAKE_KEY }, { readOnly: true });
  deny(t, "readFileSync", authFile);
  deny(t, "openSync", authFile);
  await assert.rejects(credentials.list(), namesFileAndCode(authFile));
  await assert.rejects(credentials.refusedSignIns(), namesFileAndCode(authFile));
});

test("a value starting with ! is refused as a key stored as a command, and never stored", async () => {
  assert.equal(credentialRefusal("openai", { type: "api_key", key: "!fake-command" }, isCommand), COMMAND_KEY_REASON);
  assert.equal(credentialRefusal("openai", { type: "api_key", key: "fake-key-with-!-inside" }, isCommand), undefined);
  const { inner, store } = await storeWith({});
  await assert.rejects(store.modify("openai", async () => ({ type: "api_key", key: "!fake-command" })), (error: Error) => {
    assert.match(error.message, new RegExp(COMMAND_KEY_REASON));
    assert.match(error.message, /Store the key itself, or set openai's API key environment variable/);
    assert.ok(!error.message.includes("fake-command"), "the value is not echoed");
    return true;
  });
  assert.equal(await inner.read("openai"), undefined);
});

for (const readOnly of [false, true]) {
  const how = readOnly ? "read-only (usher status)" : "writable";

  test(`${how}: a key Pi's $! escape makes a literal starting with ! is a key, not a command, and is never run downstream`, async (t) => {
    // The literal is the probe's command: run anywhere, it would leave `ran` behind.
    const { credentials, runtime, ran } = await authFileStore(t, (command) => `$${command}`, { readOnly });
    const literal = ((await credentials.read("openai")) as { key?: string } | undefined)?.key;
    assert.match(literal ?? "", /^!node "/, "the literal, as Pi's escape makes it");
    assert.deepEqual(await credentials.refusedSignIns(), []);
    assert.equal(await credentials.storedRefusal("openai"), undefined);
    assert.deepEqual(await credentials.list(), [{ providerId: "openai", type: "api_key" }]);
    // Pi's model runtime resolves the key as a request would.
    assert.ok((await runtime.checkAuth("openai")) !== undefined, "openai has a usable key");
    assert.equal(ran(), false, "the literal was never run");
  });

  test(`${how}: an environment variable whose value starts with ! is a key, not a command`, async (t) => {
    const before = process.env.USHER_TEST_BANG_KEY;
    t.after(() => {
      if (before === undefined) delete process.env.USHER_TEST_BANG_KEY;
      else process.env.USHER_TEST_BANG_KEY = before;
    });
    process.env.USHER_TEST_BANG_KEY = "!fake-key-5678";
    const { credentials } = await authFileStore(t, () => "$USHER_TEST_BANG_KEY", { readOnly });
    assert.deepEqual(await credentials.read("openai"), { type: "api_key", key: "!fake-key-5678" });
    assert.deepEqual(await credentials.refusedSignIns(), []);
    assert.equal(await credentials.storedRefusal("openai"), undefined);
  });

  test(`${how}: a key stored as a command is left unresolved, refused and never run`, async (t) => {
    const { credentials, ran } = await authFileStore(t, (command) => command, { readOnly });
    assert.equal((await credentials.read("openai"))?.key, undefined);
    assert.deepEqual(await credentials.refusedSignIns(), [{ providerId: "openai", kind: "command-key", reason: COMMAND_KEY_REASON }]);
    assert.equal(await credentials.storedRefusal("openai"), COMMAND_KEY_REASON);
    assert.equal(ran(), false);
  });
}

test("Pi's $! escape typed as a key is stored as typed, and read back as the literal key", async (t) => {
  const { credentials, authFile } = await authFileStore(t, () => "fake-openai-key-1234");
  assert.deepEqual(await credentials.modify("openai", async () => ({ type: "api_key", key: "$!fake-key-1234" })), { type: "api_key", key: "$!fake-key-1234" });
  assert.equal(JSON.parse(fs.readFileSync(authFile, "utf8")).openai.key, "$!fake-key-1234", "stored as typed, as Pi stores it");
  assert.deepEqual(await credentials.read("openai"), { type: "api_key", key: "!fake-key-1234" });
  assert.deepEqual(await credentials.refusedSignIns(), []);
});

test("a key stored as a command is not replaced unless allowed, and its refusal ends once it is replaced or removed", async (t) => {
  const { credentials, authFile } = await authFileStore(t, (command) => command);
  assert.equal((await credentials.read("openai"))?.key, undefined);
  assert.deepEqual(await credentials.refusedSignIns(), [{ providerId: "openai", kind: "command-key", reason: COMMAND_KEY_REASON }]);
  assert.equal(await credentials.storedRefusal("openai"), COMMAND_KEY_REASON);
  const before = fs.readFileSync(authFile);
  await assert.rejects(
    credentials.modify("openai", async () => ({ type: "api_key", key: "fake-openai-key-5678" })),
    /does not replace the sign-in stored for openai \(an API key stored as a command, which Usher does not run\): it belongs to another tool/,
  );
  assert.deepEqual(fs.readFileSync(authFile), before, "left as it was");

  credentials.allowReplacing("openai");
  await credentials.modify("openai", async () => ({ type: "api_key", key: "fake-openai-key-5678" }));
  assert.deepEqual(await credentials.refusedSignIns(), [], "replaced");

  fs.writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "!fake-command-stored-by-another-tool" } }));
  assert.equal((await credentials.read("openai"))?.key, undefined);
  await credentials.delete("openai");
  assert.deepEqual(await credentials.refusedSignIns(), [], "removed");
});
