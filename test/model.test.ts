import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { fauxAssistantMessage, startHarness, type Harness } from "./harness.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

type SelectOption = Extract<SessionConfigOption, { type: "select" }>;

/** The model option as Hallpass reads it: the first select option with category "model". */
function modelOption(configOptions: SessionConfigOption[] | null | undefined): SelectOption | undefined {
  return configOptions?.find((o): o is SelectOption => o.type === "select" && o.category === "model");
}

function offeredValues(option: SelectOption | undefined): string[] {
  return (option?.options ?? []).map((o) => ("value" in o ? o.value : ""));
}

test("session/new returns a model option listing the usable models across providers", async () => {
  h = await startHarness();
  const created = await h.newSession();

  const option = modelOption(created.configOptions);
  assert.ok(option, "a select option with category model");
  assert.equal(option.id, "model");
  assert.equal(option.name, "Model");
  assert.equal(option.currentValue, "faux/faux-1");
  // vault has no key, so vault-1 is not offered
  assert.deepEqual(offeredValues(option), ["faux/faux-1", "faux/faux-2", "faux-b/b-1"]);
  assert.deepEqual(option.options[0], { value: "faux/faux-1", name: "Faux One", description: "faux" });
});

test("set_config_option switches the session's model for the next turn and returns the full options", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  h.faux.setResponses([fauxAssistantMessage("from faux")]);
  h.fauxB.setResponses([fauxAssistantMessage("from faux-b")]);
  const replyText = () =>
    h
      .updatesFor(sessionId, "agent_message_chunk")
      .map((u) => (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? u.content.text : ""))
      .join("");

  await h.prompt(sessionId, "first");
  assert.equal(replyText(), "from faux");

  const res = await h.agent.request("session/set_config_option", { sessionId, configId: "model", value: "faux-b/b-1" });
  assert.equal(modelOption(res.configOptions)?.currentValue, "faux-b/b-1");
  assert.deepEqual(offeredValues(modelOption(res.configOptions)), ["faux/faux-1", "faux/faux-2", "faux-b/b-1"]);

  await h.prompt(sessionId, "second");
  assert.equal(replyText(), "from faux" + "from faux-b");
  assert.equal(h.faux.getPendingResponseCount(), 0);
  assert.equal(h.fauxB.getPendingResponseCount(), 0);
});

test("set_config_option rejects an unknown option and a value that was not offered with invalid params", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  const code = (error: { code: number }) => {
    assert.equal(error.code, -32602);
    return true;
  };
  await assert.rejects(h.agent.request("session/set_config_option", { sessionId, configId: "model", value: "faux/nope" }), code);
  // vault-1 exists but has no key, so it is not offered
  await assert.rejects(h.agent.request("session/set_config_option", { sessionId, configId: "model", value: "vault/vault-1" }), code);
  await assert.rejects(h.agent.request("session/set_config_option", { sessionId, configId: "mode", value: "faux/faux-2" }), code);
  await assert.rejects(h.agent.request("session/set_config_option", { sessionId, configId: "model", type: "boolean", value: true }), code);

  // nothing changed: the session still answers with its first model
  h.faux.setResponses([fauxAssistantMessage("still faux")]);
  assert.equal((await h.prompt(sessionId, "hi")).stopReason, "end_turn");
  assert.equal(h.faux.getPendingResponseCount(), 0);
});

test("set_config_option for an unknown session fails with Session not found", async () => {
  h = await startHarness();
  await h.newSession();
  await assert.rejects(
    h.agent.request("session/set_config_option", { sessionId: "no-such-session", configId: "model", value: "faux/faux-2" }),
    (error: { code: number; message: string }) => {
      assert.equal(error.code, -32002);
      assert.match(error.message, /Session not found: no-such-session/);
      return true;
    },
  );
});

const VAULT_KEY = "sk-usher-test-9f3c1e7a52b84d06";

test("a prompt whose chosen model lost its credential fails naming the provider, without the secret", async () => {
  h = await startHarness();
  await h.modelRuntime.setRuntimeApiKey("vault", VAULT_KEY);
  const { sessionId, configOptions } = await h.newSession();
  assert.ok(offeredValues(modelOption(configOptions)).includes("vault/vault-1"), "vault-1 is offered once it has a key");
  await h.agent.request("session/set_config_option", { sessionId, configId: "model", value: "vault/vault-1" });

  await h.modelRuntime.removeRuntimeApiKey("vault");
  h.vault.setResponses([fauxAssistantMessage("must not be reached")]);
  await assert.rejects(h.prompt(sessionId, "Hello"), (error: { code: number; message: string; data: { message: string } }) => {
    assert.match(error.message, /\bvault\b/);
    assert.match(error.message, /No API key or login/);
    assert.equal(error.data.message, error.message);
    assert.ok(!error.message.includes(VAULT_KEY));
    return true;
  });
  assert.equal(h.vault.getPendingResponseCount(), 1, "the model was never called");
  assert.ok(!h.agentOutput().includes(VAULT_KEY), "the key never appears on the wire");
});

test("with no usable model, session/new succeeds without a model option and the prompt fails readably", async () => {
  h = await startHarness({ models: "none" });
  const created = await h.newSession();
  assert.equal(modelOption(created.configOptions), undefined);
  assert.deepEqual(created.configOptions, []);

  await assert.rejects(h.prompt(created.sessionId, "Hello"), (error: { code: number; message: string; data: { message: string } }) => {
    assert.match(error.message, /No model is usable/);
    assert.match(error.message, /API key or login/);
    const [, named = ""] = /Providers without an API key or login: (.*)\.$/.exec(error.message) ?? [];
    assert.ok(named.split(", ").includes("vault"), `names the provider that lacks a login: ${named}`);    assert.equal(error.data.message, error.message);
    return true;
  });
  // and a client that sets a model anyway is refused: nothing was offered
  await assert.rejects(
    h.agent.request("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: "vault/vault-1" }),
    (error: { code: number }) => error.code === -32602,
  );
});

test("config_option_update carries the full options when the usable models change under the session", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  const updates = () => h.updatesFor(sessionId, "config_option_update");

  // The client's own change is answered in the response and is not echoed as an update.
  await h.agent.request("session/set_config_option", { sessionId, configId: "model", value: "faux/faux-2" });
  h.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);
  await h.prompt(sessionId, "first");
  assert.equal(updates().length, 0);

  // A login through Pi (simulated: a key set on the runtime) makes vault-1 usable.
  await h.modelRuntime.setRuntimeApiKey("vault", VAULT_KEY);
  await h.prompt(sessionId, "second");
  const [update, ...rest] = updates();
  assert.equal(rest.length, 0);
  assert.ok(update && update.sessionUpdate === "config_option_update");
  const option = modelOption(update.configOptions);
  assert.equal(option?.currentValue, "faux/faux-2");
  assert.deepEqual(offeredValues(option), ["faux/faux-1", "faux/faux-2", "faux-b/b-1", "vault/vault-1"]);
  // it arrived before the prompt response: the third prompt starts after, and adds nothing
  await h.prompt(sessionId, "third");
  assert.equal(updates().length, 1, "no update while the options stay the same");
  assert.ok(!h.agentOutput().includes(VAULT_KEY), "the key never appears on the wire");
});

test("session/set_model is not implemented", async () => {
  h = await startHarness();
  const { sessionId } = await h.newSession();
  await assert.rejects(
    h.agent.request("session/set_model" as never, { sessionId, modelId: "faux/faux-2" } as never),
    (error: { code: number }) => {
      assert.equal(error.code, -32601);
      return true;
    },
  );
});
