// The model choice Usher offers over ACP, and the readable error for a missing credential.
// Credentials stay with Pi's model runtime: this module only asks which providers have one
// and never reads, stores or prints a credential value.
import type * as acp from "@agentclientprotocol/sdk";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CHATGPT_SIGN_IN, providerRefusal, replaceCommand, signInRefusal, type RefusedSignIn } from "./sign-ins.ts";

/** The `configId` of the model option. */
export const MODEL_CONFIG_ID = "model";

/** The value a client sends to pick `model`: `<provider>/<modelId>`. */
export function modelValue(model: Pick<Model<Api>, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

/**
 * The model a Pi session really has. A session created with no usable model carries Pi's
 * placeholder (provider and id both "unknown", from pi-agent-core); that counts as none.
 */
export function chosenModel(model: Model<Api> | undefined): Model<Api> | undefined {
  return model && !(model.provider === "unknown" && model.id === "unknown") ? model : undefined;
}

export interface ModelOffer {
  /** The session's `configOptions`: one model select, or none when no model is usable. */
  configOptions: acp.SessionConfigOption[];
  /** The offered models by value. */
  models: Map<string, Model<Api>>;
}

/**
 * The models that can be used right now (those with a credential), as the model option. `signal`:
 * stops the credential reads (a wait on Pi's auth-file lock) when it aborts, rejecting.
 */
export async function offerModels(runtime: ModelRuntime, sessionModel: Model<Api> | undefined, options: { signal?: AbortSignal } = {}): Promise<ModelOffer> {
  const current = chosenModel(sessionModel);
  const available = await runtime.getAvailable(undefined, { signal: options.signal });
  const models = new Map(available.map((model) => [modelValue(model), model]));
  // Without a usable model, or in a session that has none, there is nothing to choose between.
  if (models.size === 0 || !current) return { configOptions: [], models };
  const option: acp.SessionConfigOption = {
    id: MODEL_CONFIG_ID,
    name: "Model",
    type: "select",
    category: "model",
    // A session model that is no longer usable is still the current one: the next prompt says why.
    currentValue: modelValue(current),
    options: [...models].map(([value, model]) => ({ value, name: model.name, description: model.provider })),
  };
  return { configOptions: [option], models };
}

/**
 * Usher's default model for a session with no chosen model: the first entry, in this order, whose
 * provider has a credential Usher uses. Each is the provider's newest general model at its middle
 * price (Pi 1.5.2's own default for anthropic is the costliest tier, Opus). Review when Pi's
 * catalogue changes; an entry Pi no longer lists is skipped. None usable: Pi picks.
 */
export const DEFAULT_MODELS: readonly { provider: string; id: string }[] = [
  { provider: "anthropic", id: "claude-sonnet-5-5" },
  { provider: "openai", id: "gpt-6.1-sol" },
  { provider: "google", id: "gemini-4-argon" },
];

/** The model DEFAULT_MODELS picks among the usable ones, or undefined (Pi picks); `signal` aborts the Sign-in read. */
export async function defaultModel(runtime: ModelRuntime, options: { signal?: AbortSignal } = {}): Promise<Model<Api> | undefined> {
  const available = await runtime.getAvailable(undefined, { signal: options.signal });
  for (const entry of DEFAULT_MODELS) {
    const model = available.find((m) => m.provider === entry.provider && m.id === entry.id);
    if (model) return model;
  }
  return undefined;
}

/**
 * What of `refused` Pi's auth file stores, which `usher login … --replace` replaces: a key stored
 * as a `command`, another `sign-in`, or undefined for a credential found elsewhere (an environment
 * variable, or a key handed in).
 */
function storedAs(refused: RefusedSignIn): "command" | "sign-in" | undefined {
  if (refused.kind === "command-key") return "command";
  return refused.kind === "stored" ? "sign-in" : undefined;
}

/**
 * The readable reason a prompt cannot run for lack of a credential, or undefined when it can.
 * It names the provider and says a sign-in is missing, and names the sign-ins
 * Usher does not use (`refused`, stored or from the environment) by provider and kind; it never carries a credential.
 * `fromInside`: the prompt was sent inside `usher code`, where /login signs in too.
 */
export async function credentialProblem(
  runtime: ModelRuntime,
  sessionModel: Model<Api> | undefined,
  refused: readonly RefusedSignIn[] = [],
  { fromInside = false }: { fromInside?: boolean } = {},
): Promise<string | undefined> {
  // While Pi's auth file holds a refused entry for Sign in with ChatGPT's provider, the plain
  // command is refused ("Usher will not replace it"): name the one that replaces it, or none.
  const chatgptHeld = refused.some((r) => r.providerId === CHATGPT_SIGN_IN.providerId && storedAs(r));
  const chatgpt = chatgptHeld ? replaceCommand(runtime, CHATGPT_SIGN_IN.providerId, CHATGPT_SIGN_IN.name) : `\`usher login ${CHATGPT_SIGN_IN.name}\``;
  const login = `with ${fromInside ? "/login or " : ""}\`usher login <provider>\`${chatgpt ? ` (or Sign in with ChatGPT: ${chatgpt})` : ""}`;
  const model = chosenModel(sessionModel);
  if (!model) {
    // The providers that have models but no credential, in the runtime's order; not those Usher
    // has no way to use (refused outright, or offering only a sign-in Usher refuses).
    const usable = new Set((await runtime.getAvailable()).map((available) => available.provider));
    const lacking = runtime
      .getProviders()
      .filter((provider) => !usable.has(provider.id) && runtime.getModels(provider.id).length > 0)
      .filter((provider) => !providerRefusal(provider.id))
      .filter((provider) => provider.auth.apiKey || (provider.auth.oauth && !signInRefusal(provider.id, "oauth")))
      .map((provider) => provider.id);
    const notUsed = refused.length > 0 ? ` Usher does not use these sign-ins: ${refused.map((r) => `${r.providerId} (${r.reason})`).join("; ")}.` : "";
    const named = lacking.length > 0 ? ` Providers without a sign-in: ${lacking.join(", ")}.` : "";
    // `usher login` (and /login) leave a stored sign-in Usher does not use in place unless --replace is given.
    const replaceable = refused.flatMap((r) => {
      const stored = storedAs(r);
      const command = stored && replaceCommand(runtime, r.providerId);
      return command ? [{ stored, command }] : [];
    });
    const what = replaceable.every((r) => r.stored === "command") ? "command" : "sign-in";
    const replace = replaceable.length > 0 ? ` Replace the stored ${what} with ${replaceable.map((r) => r.command).join(" or ")}, or` : "";
    return `No model is usable: no provider has a sign-in.${notUsed}${replace} ${replace ? "add" : "Add"} an API key for a provider ${login}, or set the provider's API key environment variable, then start a new session.${named}`;
  }
  if (runtime.hasConfiguredAuth(model.provider) || (await runtime.checkAuth(model.provider)) !== undefined) return undefined;
  const own = refused.find((r) => r.providerId === model.provider);
  const notUsed = own ? ` Usher does not use ${own.reason}; an API key is needed.` : "";
  // `usher login` (and /login) leave a stored sign-in Usher does not use in place unless --replace
  // is given. For a key stored as a command of a provider it does not accept, the file is the only
  // place to replace the command; another stored sign-in no Usher sign-in replaces gets no command.
  const stored = new Set(refused.filter((r) => r.providerId === model.provider).map(storedAs));
  const storedCommand = stored.has("command");
  const storedSignIn = stored.has("sign-in");
  const replace = storedCommand || storedSignIn ? replaceCommand(runtime, model.provider) : undefined;
  const advice = storedCommand
    ? replace
      ? `Replace the stored command with ${replace}`
      : "Replace the stored command in Pi's auth file (auth.json in Pi's agent directory) with the key itself"
    : storedSignIn
      ? replace && `Replace it with ${replace}`
      : `Add an API key for ${model.provider} ${login}`;
  return `No sign-in found for provider ${model.provider} (model ${modelValue(model)}).${notUsed} ${advice ? `${advice}, or choose another model` : "Choose another model"}.`;
}
