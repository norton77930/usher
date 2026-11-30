// The environment of the shell tools (`bash`, `powershell`): Usher's own, without the variables
// Pi reads provider credentials from and without what is Usher's own (NOT_INHERITED, as for MCP
// servers), so that a command the model runs cannot print a key. Usher's process environment is
// not changed: Pi reads the keys from there.
//
// Pi's tools take the environment of each command from a spawn hook given when the tool is
// created; shellTools() creates Pi's own two shell tools with that hook. A command the user types
// in the terminal interface (`!command`) is run by Pi outside the tools: userShellExtension() gives
// it the same environment through Pi's `user_bash` hook.
import type { ExtensionFactory, ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { NOT_INHERITED } from "./mcp-servers.ts";

/**
 * Credential variables of Amazon Bedrock, which Pi reads (pi-ai providers/amazon-bedrock.js) but
 * does not list among its API-key variables (findEnvKeys leaves out "ambient" sources on purpose).
 */
const BEDROCK_CREDENTIALS = ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];

/**
 * The names of the variables set in Usher's environment that the shell tools do not get: each
 * provider's API-key variables as Pi finds them set (pi-ai's findEnvKeys, for every provider of
 * the model runtime), Bedrock's credentials, and NOT_INHERITED.
 */
type HiddenNames = () => Iterable<string>;

/** `env` without the variables named by `hidden`, compared without case (as Windows does). */
export function withoutHidden(env: NodeJS.ProcessEnv, hidden: Iterable<string>): NodeJS.ProcessEnv {
  const names = new Set([...hidden].map((name) => name.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !names.has(name.toUpperCase())));
}

/** The hidden variables of `modelRuntime`'s shell commands (HiddenNames), read when called. */
async function hiddenNames(modelRuntime: ModelRuntime): Promise<HiddenNames> {
  const { findEnvKeys } = await import("@earendil-works/pi-ai/compat");
  // Read when each command starts, so a variable set later is hidden too.
  return () => [...modelRuntime.getProviders().flatMap((provider) => findEnvKeys(provider.id) ?? []), ...BEDROCK_CREDENTIALS, ...NOT_INHERITED];
}

/**
 * A Pi extension that runs each command the user types in the terminal interface (`!command`,
 * `!!command`) as Pi would, in its local shell, but without the hidden variables. Pi's own
 * runner would give it Usher's whole environment.
 */
export async function userShellExtension(modelRuntime: ModelRuntime, shellOptions: { shellPath?: string } = {}): Promise<ExtensionFactory> {
  const [{ createLocalBashOperations }, hidden] = await Promise.all([import("@earendil-works/pi-coding-agent"), hiddenNames(modelRuntime)]);
  return (pi) => {
    pi.on("user_bash", () => {
      const local = createLocalBashOperations(shellOptions);
      return {
        operations: {
          exec: (command, cwd, options) => local.exec(command, cwd, { ...options, env: withoutHidden(options.env ?? process.env, hidden()) }),
        },
      };
    });
  };
}

/**
 * Pi's `bash` and `powershell` tools for `cwd`, as Pi creates them for a session (`shellOptions`
 * is what Pi gives its own bash tool), each command run without the hidden variables. Registered
 * as custom tools, they take the place of Pi's built-in ones of the same name.
 */
export async function shellTools(
  cwd: string,
  modelRuntime: ModelRuntime,
  shellOptions: { commandPrefix?: string; shellPath?: string },
): Promise<ToolDefinition[]> {
  const [{ createBashToolDefinition, createPowerShellToolDefinition }, hidden] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    hiddenNames(modelRuntime),
  ]);
  const spawnHook = <T extends { env: NodeJS.ProcessEnv }>(context: T): T => ({ ...context, env: withoutHidden(context.env, hidden()) });
  // Pi's definitions are typed for their own parameters; a session holds them as ToolDefinition.
  return [
    createBashToolDefinition(cwd, { ...shellOptions, spawnHook }) as unknown as ToolDefinition,
    createPowerShellToolDefinition(cwd, { spawnHook }) as unknown as ToolDefinition,
  ];
}
