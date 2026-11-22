// The sign-in rule (Hallpass 042 D-042-6) at the credential store Usher's model runtime reads:
// refused credentials are invisible to Pi, never refreshed, never written. Fake values only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryCredentialStore, type Credential } from "@earendil-works/pi-ai";
import { credentialRefusal, signInRefusal, UsherCredentialStore } from "../src/sign-ins.ts";

const IN_AN_HOUR = Date.now() + 3600_000;
const oauth = (access: string): Credential => ({ type: "oauth", access, refresh: `${access}-refresh`, expires: IN_AN_HOUR });

async function storeWith(entries: Record<string, Credential>) {
  const inner = new InMemoryCredentialStore();
  for (const [providerId, credential] of Object.entries(entries)) await inner.modify(providerId, async () => credential);
  return { inner, store: new UsherCredentialStore(inner) };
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
  assert.match(credentialRefusal("anthropic", { type: "api_key", key: token }) ?? "", /Claude Pro\/Max token stored as an API key/);
  assert.equal(credentialRefusal("anthropic", { type: "api_key", key: "sk-ant-api03-fake" }), undefined);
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
