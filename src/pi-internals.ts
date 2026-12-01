// The only place that names Pi's internal modules. Pi's entry does not export its auth-file store,
// and loading the whole entry takes about twice as long as these modules, which keeps `usher
// status` quick. Pi's `exports` refuses a subpath, so each is imported by a relative path
// into Pi's package (Pi's version is pinned; see ADR 0001). The specifiers are literals, so a
// bundler follows them, and they name the very files Pi's entry imports, so the process holds one
// instance of each: the credential store Usher wraps is the one Pi uses. This file sits one
// directory below the package root both as source (src/) and as built output (dist/).
//
// Each module is loaded on first use, and `name` is checked to be exported, so a moved module
// fails readably.

type AuthStorageModule = typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js");
type ConfigModule = typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/config.js");
type SlashCommandsModule = typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js");
type ModelRuntimeModule = typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js");
type ConfigValueModule = typeof import("../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js");

function checked<T>(module: T, file: string, name: string): T {
  if ((module as Record<string, unknown>)[name] === undefined) {
    throw new Error(`Pi's ${name} was not found where Usher expects it (${file}).`);
  }
  return module;
}

/** Pi's `core/auth-storage.js`, checked to export `name`. */
export async function piAuthStorageModule(name: "AuthStorage" | "ReadOnlyAuthStorage" | "FileAuthStorageBackend"): Promise<AuthStorageModule> {
  return checked(await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js"), "./core/auth-storage.js", name);
}

/** Pi's `config.js`, checked to export `name` (`getAgentDir` unless named). */
export async function piConfigModule(name: "getAgentDir" | "detectInstallChange" = "getAgentDir"): Promise<ConfigModule> {
  return checked(await import("../node_modules/@earendil-works/pi-coding-agent/dist/config.js"), "./config.js", name);
}

/** Pi's `core/resolve-config-value.js`, checked to export `resolveConfigValue` and `isCommandConfigValue`. */
export async function piConfigValueModule(): Promise<ConfigValueModule> {
  const module = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js");
  return checked(checked(module, "./core/resolve-config-value.js", "resolveConfigValue"), "./core/resolve-config-value.js", "isCommandConfigValue");
}

/** Pi's `core/slash-commands.js`, checked to export `BUILTIN_SLASH_COMMANDS`. */
export async function piSlashCommandsModule(): Promise<SlashCommandsModule> {
  return checked(await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js"), "./core/slash-commands.js", "BUILTIN_SLASH_COMMANDS");
}

/** Pi's `core/model-runtime.js`, checked to export `ModelRuntime`. */
export async function piModelRuntimeModule(): Promise<ModelRuntimeModule> {
  return checked(await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js"), "./core/model-runtime.js", "ModelRuntime");
}
