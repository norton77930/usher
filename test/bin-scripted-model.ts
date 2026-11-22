// Preloaded into a bin subprocess (`node --import <this file> dist/bin.js`) so that it runs
// offline with a scripted model, as the in-process harness does: Pi's faux provider is
// registered on the model runtime the bin creates. The bin itself is unchanged.
//
// Every reply lists the user and assistant text the model was given, so a test can see
// which earlier turns reached the model as context. With USHER_TEST_FIRST_TOOL=<tool name>, the
// first reply calls that tool instead.
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";

function text(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

const create = ModelRuntime.create.bind(ModelRuntime);
ModelRuntime.create = async (...args: Parameters<typeof create>) => {
  const runtime = await create(...args);
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", name: "Faux One" }] });
  const reply = (context: { messages: Message[] }) =>
    fauxAssistantMessage(
      `Seen: ${context.messages
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map(text)
        .join(" | ")}`,
    );
  const firstTool = process.env.USHER_TEST_FIRST_TOOL;
  const first = firstTool ? [fauxAssistantMessage([fauxToolCall(firstTool, {}, { id: "call_first" })], { stopReason: "toolUse" })] : [];
  faux.setResponses([...first, ...Array.from({ length: 20 }, () => reply)]);
  runtime.registerNativeProvider(faux.provider);
  // Registering refreshes the available models in the background, and a new session picks its
  // model from that snapshot: without this wait, a loaded machine starts sessions with no model.
  // An availability pass that a later one overtakes leaves the old snapshot, so check again until
  // the faux provider is in it (the background pass can overtake only once).
  for (let pass = 0; pass < 10 && !runtime.hasConfiguredAuth("faux"); pass++) await runtime.getAvailable();
  return runtime;
};
