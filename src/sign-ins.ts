// Which sign-ins Usher uses (Hallpass 042 D-042-6), and the model runtime built on that rule.
//
// Allowed: a provider API key (stored in Pi's auth file or in the provider's environment
// variable), and OpenAI's "Sign in with ChatGPT" (Pi's openai-chatgpt flow, stored as an OAuth
// credential of provider `openai`). Every other subscription sign-in is refused: Claude Pro/Max
// (Anthropic forbids it in third-party tools), openai-codex (reuses the Codex CLI's client), and
// any provider's sign-in whose terms for third-party tools have not been checked (xAI among them).
// GitHub Copilot is refused with any credential: its requests present Visual Studio Code.
//
// The rule is applied where Pi reads credentials: Usher's model runtime gets a credential store
// that hides every refused credential, so Pi never sees, uses or refreshes one. A provider whose
// stored credential is hidden falls back to its environment variable, as with nothing stored.
// Nothing here reads, keeps or prints a credential value; refusals name the provider and the kind.
import path from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** The `usher login` name of OpenAI's Sign in with ChatGPT, and the Pi provider it signs in to. */
export const CHATGPT_SIGN_IN = { name: "openai-chatgpt", providerId: "openai" } as const;

/** The name Usher introduces itself with in a sign-in (OpenAI's agent name hint). */
export const USHER_AGENT_NAME = "Usher";

/** Providers Usher uses with no credential at all, and why. */
const REFUSED_PROVIDERS: Readonly<Record<string, string>> = {
  "github-copilot": "GitHub Copilot requests present Visual Studio Code's identity, which Usher does not do",
};

/** Why a provider's subscription (OAuth) sign-in is refused; other providers get the default reason. */
const REFUSED_OAUTH: Readonly<Record<string, string>> = {
  anthropic: "a Claude Pro/Max sign-in, which Anthropic does not allow in third-party tools",
  "openai-codex": `a Codex CLI sign-in (openai-codex); use Sign in with ChatGPT (usher login ${CHATGPT_SIGN_IN.name}) or an OpenAI API key`,
  xai: "an xAI subscription sign-in, which Usher does not offer (an xAI API key works)",
};

/** Providers whose subscription sign-in Usher uses. */
const ALLOWED_OAUTH: ReadonlySet<string> = new Set([CHATGPT_SIGN_IN.providerId]);

/**
 * Why Usher does not use a credential of `type` for `providerId`, or undefined when it does. The
 * reason names the provider and the kind of sign-in only.
 */
export function signInRefusal(providerId: string, type: string): string | undefined {
  const provider = REFUSED_PROVIDERS[providerId];
  if (provider) return provider;
  if (type === "api_key") return undefined;
  if (type === "oauth") {
    if (ALLOWED_OAUTH.has(providerId)) return undefined;
    return (
      REFUSED_OAUTH[providerId] ??
      `a ${providerId} subscription sign-in, which Usher does not offer (its terms for third-party tools have not been checked)`
    );
  }
  return `a kind of ${providerId} credential Usher does not know`;
}

/** Whether Usher uses `providerId` with any credential at all. */
export function providerRefusal(providerId: string): string | undefined {
  return REFUSED_PROVIDERS[providerId];
}

/** A stored credential Usher does not use: its provider and why, never its value. */
export interface RefusedSignIn {
  providerId: string;
  reason: string;
}

/** A credential store that shows Pi only the credentials Usher uses (see the top of this file). */
export class UsherCredentialStore implements CredentialStore {
  private readonly inner: CredentialStore;

  constructor(inner: CredentialStore) {
    this.inner = inner;
  }

  private visible(providerId: string, credential: Credential | undefined): Credential | undefined {
    return credential && signInRefusal(providerId, credential.type) === undefined ? credential : undefined;
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    return this.visible(providerId, await this.inner.read(providerId, options));
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    return (await this.inner.list(options)).filter((entry) => signInRefusal(entry.providerId, entry.type) === undefined);
  }

  /**
   * Pi's write path (a login, an OAuth refresh). `fn` sees a refused credential as none, so it is
   * never refreshed; a write of a refused kind is refused; and a refused credential left in place
   * is not handed back.
   */
  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    const post = await this.inner.modify(
      providerId,
      async (current) => {
        const next = await fn(this.visible(providerId, current));
        const refusal = next && signInRefusal(providerId, next.type);
        if (refusal) throw new Error(`Usher does not store ${refusal}.`);
        return next;
      },
      options,
    );
    return this.visible(providerId, post);
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.inner.delete(providerId, options);
  }

  /** The stored credentials Usher does not use, by provider and reason. */
  async refusedSignIns(options?: AuthOperationOptions): Promise<RefusedSignIn[]> {
    return (await this.inner.list(options)).flatMap((entry) => {
      const reason = signInRefusal(entry.providerId, entry.type);
      return reason ? [{ providerId: entry.providerId, reason }] : [];
    });
  }
}

/**
 * One of Pi's modules, by its path next to Pi's entry point (Pi's version is pinned). Loading only
 * what the model runtime needs takes about half as long as Pi's whole package, which keeps
 * `usher status` quick; the package, loaded later for a session, shares these module instances.
 * `name` is checked to be exported, so a moved module fails readably.
 */
async function piModule<T>(file: string, name: string): Promise<T> {
  const url = new URL(file, import.meta.resolve("@earendil-works/pi-coding-agent"));
  const module = (await import(url.href)) as Record<string, unknown>;
  if (module[name] === undefined) throw new Error(`Pi's ${name} was not found where Usher expects it (${file}).`);
  return module as T;
}

/** Pi's own auth-file store (`AuthStorage`, ModelRuntime's default store; Pi does not export it). */
async function piAuthStorage(authPath: string): Promise<CredentialStore> {
  const { AuthStorage } = await piModule<{ AuthStorage: { create: (authPath: string) => CredentialStore } }>("./core/auth-storage.js", "AuthStorage");
  return AuthStorage.create(authPath);
}

/**
 * Leave a provider Usher refuses outright with no way to resolve a credential, so neither a
 * stored credential nor an environment variable makes it usable. Its models stay listed.
 */
function blockRefusedProviders(runtime: ModelRuntime): void {
  for (const providerId of Object.keys(REFUSED_PROVIDERS)) {
    const provider = runtime.getProvider(providerId);
    if (!provider) continue;
    runtime.registerNativeProvider({
      ...provider,
      auth: { apiKey: { name: provider.auth.apiKey?.name ?? provider.name, check: async () => undefined, resolve: async () => undefined } },
    });
  }
}

export interface UsherModels {
  runtime: ModelRuntime;
  credentials: UsherCredentialStore;
}

/**
 * Usher's model runtime over Pi's auth file (`<Pi agent dir>/auth.json`, the agent dir from
 * PI_CODING_AGENT_DIR or ~/.pi/agent), with the sign-in rule applied. The start-up availability
 * pass runs offline and after the refused providers are blocked; `refreshOnCreate: false` skips it
 * (availability is then checked on first use).
 */
export async function openUsherModels(options: { refreshOnCreate?: boolean } = {}): Promise<UsherModels> {
  const [{ getAgentDir }, { ModelRuntime }] = await Promise.all([
    piModule<{ getAgentDir: typeof import("@earendil-works/pi-coding-agent").getAgentDir }>("./config.js", "getAgentDir"),
    piModule<{ ModelRuntime: typeof import("@earendil-works/pi-coding-agent").ModelRuntime }>("./core/model-runtime.js", "ModelRuntime"),
  ]);
  const credentials = new UsherCredentialStore(await piAuthStorage(path.join(getAgentDir(), "auth.json")));
  const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
  blockRefusedProviders(runtime);
  if (options.refreshOnCreate !== false) {
    await runtime.refresh({ allowNetwork: false });
    // Blocking a provider also starts a background refresh (Pi's registerNativeProvider). When
    // its availability pass started after this one, this one returned without writing the
    // snapshot new sessions pick a model from; one more pass, now the latest, writes it.
    await runtime.getAvailable();
  }
  return { runtime, credentials };
}
