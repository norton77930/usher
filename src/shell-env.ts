// The environment of the shell tools (`bash`, `powershell`): Usher's own, without the variables
// Pi reads provider credentials from and without what is Usher's own (NOT_INHERITED, as for MCP
// servers), so that a command the model runs cannot print a key. Usher's process environment is
// not changed: Pi reads the keys from there.
//
// Pi's tools take the environment of each command from a spawn hook given when the tool is
// created; shellTools() creates Pi's own two shell tools with that hook. A command the user types
// in the terminal interface (`!command`) is run by Pi outside the tools: userShellExtension() gives
// it the same environment through Pi's `user_bash` hook.
//
// Both also refuse a shell found in the working directory (refuseShellInWorkingDirectory).
import path from "node:path";
import type { BashOperations, ExtensionFactory, ModelRuntime, PowerShellOperations, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { NOT_INHERITED } from "./mcp-servers.ts";
import { mayBeSamePath, realPath } from "./path-rule.ts";

/**
 * Credential variables of Amazon Bedrock, which Pi reads (pi-ai providers/amazon-bedrock.js) but
 * does not list among its API-key variables (findEnvKeys leaves out "ambient" sources on purpose).
 */
const BEDROCK_CREDENTIALS = ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];

/**
 * The names of the variables set in Usher's environment that the shell tools do not get: each
 * provider's API-key variables as Pi finds them set (pi-ai's findEnvKeys, for every provider of
 * the model runtime), Bedrock's credentials, NOT_INHERITED, and those Usher set for itself only
 * (setForUsherOnly).
 */
type HiddenNames = () => Iterable<string>;

/** `env` without the variables named by `hidden`, compared without case (as Windows does). */
export function withoutHidden(env: NodeJS.ProcessEnv, hidden: Iterable<string>): NodeJS.ProcessEnv {
  const names = new Set([...hidden].map((name) => name.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !names.has(name.toUpperCase())));
}

/**
 * The variables Usher set in its own environment for the programs it starts itself, each with the
 * value it set and what the user had set before (undefined: nothing). A variable whose value is no
 * longer the one Usher set was changed since, and is no longer Usher's.
 */
const usherOnly = new Map<string, { value: string; before: string | undefined }>();

/** The names in `usherOnly` that still hold the value Usher set. */
function usherOnlyNames(): string[] {
  return [...usherOnly].filter(([name, { value }]) => process.env[name] === value).map(([name]) => name);
}

/**
 * Set `name` to `value` in Usher's environment, for the programs Usher (and Pi in it) starts, and
 * keep it from the shell commands, which then run as in the user's terminal. A variable the user
 * had set before is left as it is, and the commands still get it.
 */
export function setForUsherOnly(name: string, value: string): void {
  if (process.env[name] !== undefined) return;
  process.env[name] = value;
  usherOnly.set(name, { value, before: undefined });
}

/**
 * Set `name` to `value` in Usher's environment, for the programs Usher (and Pi in it) starts, as
 * setForUsherOnly does, but over a value the user had set before: Usher's own Pi needs its value,
 * and the shell commands get the user's (or none, when the user set none).
 */
export function replaceForUsherOnly(name: string, value: string): void {
  const known = usherOnly.get(name);
  // Called again while the value is still Usher's own: what the user had set is the first value.
  const before = known && process.env[name] === known.value ? known.before : process.env[name];
  process.env[name] = value;
  usherOnly.set(name, { value, before });
}

/**
 * `env` as the shell commands get it: without the hidden variables (and the names Usher set for
 * itself only), and with the user's own value of those Usher replaced (replaceForUsherOnly).
 */
function commandEnv(env: NodeJS.ProcessEnv, hidden: HiddenNames): NodeJS.ProcessEnv {
  const users = [...usherOnly].filter(([name, { value, before }]) => before !== undefined && process.env[name] === value).map(([name, { before }]) => [name, before!]);
  return { ...withoutHidden(env, hidden()), ...Object.fromEntries(users) };
}

/**
 * From here on, a program this process starts by name alone is found on PATH only. Pi starts rg,
 * fd and fdfind (at every start and on each grep and find, rg in the folder searched), git and
 * where by name alone, with Usher's whole environment; so do MCP servers started by their command.
 * On Windows, Node would first take a program of that name from the folder it is started in, such
 * as one the working directory holds. Node (libuv) skips that folder while this process's own
 * environment has NoDefaultCurrentDirectoryInExePath, read at each start, and the programs started
 * inherit the variable. A PATH entry that is itself relative (such as `.`) is still searched. Shell
 * commands (the shell tools, `!`) do not get it when Usher set it, so a `cmd /c gradlew` or a batch
 * file's `call setenv.bat` finds its own file as in the user's terminal: the shell itself is
 * started by its full path. One the user had set already stays as it is, for the commands too.
 * Called where Usher starts serving: the terminal interface (terminal.ts) and ACP (adapter.ts).
 */
export function findProgramsOnPathOnly(): void {
  if (process.platform === "win32") setForUsherOnly("NoDefaultCurrentDirectoryInExePath", "1");
}

/** The hidden variables of `modelRuntime`'s shell commands (HiddenNames), read when called. */
async function hiddenNames(modelRuntime: ModelRuntime): Promise<HiddenNames> {
  const { findEnvKeys } = await import("@earendil-works/pi-ai/compat");
  // Read when each command starts, so a variable set later is hidden too.
  return () => [...modelRuntime.getProviders().flatMap((provider) => findEnvKeys(provider.id) ?? []), ...BEDROCK_CREDENTIALS, ...NOT_INHERITED, ...usherOnlyNames()];
}

/**
 * A Pi extension that runs each command the user types in the terminal interface (`!command`,
 * `!!command`) as Pi would, in its local shell, but without the hidden variables. Pi's own
 * runner would give it Usher's whole environment.
 */
export async function userShellExtension(modelRuntime: ModelRuntime, shellOptions: { shellPath?: string } = {}): Promise<ExtensionFactory> {
  const [local, hidden] = await Promise.all([bashOperations(shellOptions.shellPath), hiddenNames(modelRuntime)]);
  return (pi) => {
    pi.on("user_bash", () => {
      return {
        operations: {
          exec: (command, cwd, options) => local.exec(command, cwd, { ...options, env: commandEnv(options.env ?? process.env, hidden) }),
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
  const [{ createBashToolDefinition, createPowerShellToolDefinition }, hidden, bash, powershell] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    hiddenNames(modelRuntime),
    bashOperations(shellOptions.shellPath),
    powerShellOperations(),
  ]);
  // Pi applies the hook in the tool itself, before it hands the command to the operations.
  const spawnHook = <T extends { env: NodeJS.ProcessEnv }>(context: T): T => ({ ...context, env: commandEnv(context.env, hidden) });
  // Pi's definitions are typed for their own parameters; a session holds them as ToolDefinition.
  return [
    createBashToolDefinition(cwd, { ...shellOptions, spawnHook, operations: bash }) as unknown as ToolDefinition,
    createPowerShellToolDefinition(cwd, { spawnHook, operations: powershell }) as unknown as ToolDefinition,
  ];
}

/**
 * Pi's local bash runner, which on Windows first refuses a shell found in the command's working
 * directory and then runs the very shell it checked. `shellPath`, a shell the user names in their
 * settings, is their own choice: it is run as Pi runs it, unchecked.
 */
async function bashOperations(shellPath: string | undefined): Promise<BashOperations> {
  const { createLocalBashOperations, getShellConfig } = await import("@earendil-works/pi-coding-agent");
  // Pi too takes an empty path as none.
  if (process.platform !== "win32" || shellPath) return createLocalBashOperations({ shellPath });
  return {
    exec: async (command, cwd, options) => {
      const { shell } = getShellConfig();
      await refuseShellInWorkingDirectory(shell, cwd);
      // As a set path, Pi takes it as it is and resolves it the same way (getBashShellConfig).
      return createLocalBashOperations({ shellPath: shell }).exec(command, cwd, options);
    },
  };
}

/**
 * Pi's local PowerShell runner, which first refuses a shell found in the command's working
 * directory. Pi looks PowerShell up again when it runs the command (it takes no path), so a
 * shell put in the folder between the check and the run is not caught by this check.
 */
async function powerShellOperations(): Promise<PowerShellOperations> {
  const { createLocalPowerShellOperations, getPowerShellConfig } = await import("@earendil-works/pi-coding-agent");
  const local = createLocalPowerShellOperations();
  if (process.platform !== "win32") return local;
  return {
    exec: async (command, cwd, options) => {
      await refuseShellInWorkingDirectory(getPowerShellConfig().shell, cwd);
      return local.exec(command, cwd, options);
    },
  };
}

/**
 * Throws when `shell`, the shell Pi found for a command run in `cwd`, lies in `cwd` itself or in
 * the folder Usher's process is in. On Windows Pi finds PowerShell, and bash when Git Bash is not
 * in Program Files, with `where`, which looks in its current directory (Usher's own: the working
 * directory) before PATH, whatever NoDefaultCurrentDirectoryInExePath says. Only that folder
 * itself is refused, not what lies beneath it: `where` does not look there, and Usher started in
 * the home folder would otherwise refuse the user's own PowerShell installed under it. Compared
 * as resolved and as real paths, by the path rule (path-rule.ts); a path that is not absolute
 * counts as in it. Only called on Windows: elsewhere Pi takes /bin/bash or what `which` finds on
 * PATH.
 */
async function refuseShellInWorkingDirectory(shell: string, cwd: string): Promise<void> {
  const folders = [...(await resolvedAndReal(cwd)), ...(await resolvedAndReal(process.cwd()))];
  const files = path.win32.isAbsolute(shell) ? await resolvedAndReal(shell) : [];
  if (files.length === 0 || folders.some((folder) => files.some((file) => mayBeSamePath(path.dirname(file), folder)))) {
    throw new Error(`Usher does not run a shell found in the working directory: ${shell}`);
  }
}

/** `target` resolved, and its real path when it has one (a Store app's alias may have none). */
async function resolvedAndReal(target: string): Promise<string[]> {
  const resolved = path.resolve(target);
  try {
    return [resolved, await realPath(resolved)];
  } catch {
    return [resolved];
  }
}
