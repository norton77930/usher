// The model choice Usher offers over ACP, and the readable error for a missing credential.
// Credentials stay with Pi's model runtime: this module only asks which providers have one
// and never reads, stores or prints a credential value.
import type * as acp from "@agentclientprotocol/sdk";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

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

/** The models that can be used right now (those with a credential), as the model option. */
export async function offerModels(runtime: ModelRuntime, sessionModel: Model<Api> | undefined): Promise<ModelOffer> {
  const current = chosenModel(sessionModel);
  const available = await runtime.getAvailable();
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
 * The readable reason a prompt cannot run for lack of a credential, or undefined when it can.
 * It names the provider and says an API key or login is missing; it never carries a credential.
 */
export async function credentialProblem(runtime: ModelRuntime, sessionModel: Model<Api> | undefined): Promise<string | undefined> {
  const model = chosenModel(sessionModel);
  if (!model) {
    // The providers that have models but no credential, in the runtime's order.
    const usable = new Set((await runtime.getAvailable()).map((available) => available.provider));
    const lacking = runtime
      .getProviders()
      .map((provider) => provider.id)
      .filter((id) => !usable.has(id) && runtime.getModels(id).length > 0);
    const named = lacking.length > 0 ? ` Providers without an API key or login: ${lacking.join(", ")}.` : "";
    return `No model is usable: no provider has an API key or login. Add an API key for a provider (or log in to one) in Pi's credential settings, then start a new session.${named}`;
  }
  if (runtime.hasConfiguredAuth(model.provider) || (await runtime.checkAuth(model.provider)) !== undefined) return undefined;
  return `No API key or login found for provider ${model.provider} (model ${modelValue(model)}). Add an API key for ${model.provider} (or log in to it) in Pi's credential settings, or choose another model.`;
}
