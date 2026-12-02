// The terminal interface (`usher code`): Pi's interactive mode on a session Usher builds with the
// coding profile in the working directory, over Usher's model runtime and sign-in rules
// (sign-ins.ts), with in-memory settings and nothing loaded from disk implicitly (adapter.ts
// createPiSession). Loaded only on the `code` command (cli.ts), never on the ACP path.
//
// - The session's extensions are bound once, by the interface: the session is built unbound, as a
//   second bind would start every extension twice.
// - Permission requests are a menu of the interface, from the same gate the ACP adapter uses, and
//   the mode is changed from inside (terminal-controls.ts).
// - Pi's start-up network calls (model catalogues, version and package update checks, install
//   telemetry) are off: PI_OFFLINE is set before the model runtime is created. It also stops Pi
//   downloading fd and rg, which the user installs: Pi warns when they are not found, and Usher's
//   notice says how to install them (terminal-search-tools.ts). Pi's attribution headers stay off
//   whatever the session's settings say, and /settings has no install telemetry toggle
//   (settingsWithoutInstallTelemetry).
// - Pi's own directory (its log directory, keybindings and the other files the interface reads or
//   writes there) is Usher's, never ~/.pi/agent. Pi's auth file stays where `usher login` writes it.
// - Sessions live in the working directory's folder of the coding store, the first one (a new one,
//   or with --continue the latest) and those Pi starts from inside (/new, /fork), so Pi's /resume
//   lists only that folder: this directory's coding sessions. Pi's /import of a browser session is
//   refused (refuseBrowserImports). Every session runs in the working directory, whatever
//   directory its file names (inWorkingDirectory).
// - Pi's /login offers and starts only the sign-ins Usher uses (sign-ins.ts signInsFromInside), as
//   Usher (sign-ins.ts USHER_SIGN_IN_IDENTITY).
// - A prompt that Pi refuses for lack of a key fails with Usher's reason, such as an API key stored
//   as a command, which Usher does not run (explainMissingKey), not Pi's "No API key found".
// - Nothing names Pi's own program: on leaving, the command shown is Usher's, and only when it
//   reopens the session left; Pi's crash messages name Usher's too (leaveAsUsher).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentSession,
  AgentSessionRuntime,
  AgentSessionServices,
  CreateAgentSessionRuntimeFactory,
  CreateAgentSessionRuntimeResult,
  InteractiveModeOptions,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createPiSession, sessionFileProblem, usherOwnFolders } from "./adapter.ts";
import { credentialProblem, defaultModel } from "./model-options.ts";
import { isInside, sameDirectory } from "./path-rule.ts";
import { usherHome } from "./paths.ts";
import { piConfigModule, piSlashCommandsModule } from "./pi-internals.ts";
import { browserProfile, codingProfile } from "./profile.ts";
import { latestStoredCodingSession, newSessionDir } from "./session-store.ts";
import { setForUsherOnly, userShellExtension } from "./shell-env.ts";
import { openUsherModels, type RefusedSignIn } from "./sign-ins.ts";
import { MODE_SHORTCUT, terminalControls, type HeaderFactory } from "./terminal-controls.ts";
import { missingSearchTools, searchToolsNotice } from "./terminal-search-tools.ts";
import { usherVersion } from "./version.ts";
import { visible } from "./visible-text.ts";

export interface TerminalOptions {
  /** The working directory: where `usher code` was started. */
  cwd: string;
  /** Open the latest coding session of the working directory (`usher code --continue`), if it has one. */
  continueLatest?: boolean;
  /** The terminal the interface draws on. Unset: this process's terminal. */
  terminal?: InteractiveModeOptions["terminal"];
}

/** The session --continue would open cannot be read, or its file is damaged. Names no part of the file. */
export class StoredSessionError extends Error {
  constructor(problem: string) {
    super(`the latest coding session of this directory cannot be opened: ${problem}. Run usher code without --continue to start a new one.`);
    this.name = "StoredSessionError";
  }
}

/** Run the terminal interface until the user leaves it (Pi then ends the process). */
export async function runTerminal({ cwd, continueLatest = false, terminal }: TerminalOptions): Promise<void> {
  // Before Pi can start anything: rg, fd, git and where come from PATH, not the working directory.
  findProgramsOnPathOnly();
  // Read by Pi when the model runtime is created (no catalogue requests) and by the interface.
  process.env.PI_OFFLINE = "1";
  process.env.PI_SKIP_VERSION_CHECK = "1";
  // Pi's auth file is found here, in PI_CODING_AGENT_DIR or ~/.pi/agent as for `usher login`, and
  // its path is kept by the runtime's credential store: the variable can change afterwards. Pi's
  // /login signs in through this runtime, so it offers and starts only the sign-ins Usher uses.
  const { runtime, credentials } = await openUsherModels({ signInsFromInside: true });
  const agentDir = path.join(usherHome(), "pi-agent");
  // Asked about even inside the working directory: Usher's home (which holds Pi's directory from
  // here on) and the sign-in file's directory, read before the variable moves.
  const alwaysOutside = await usherOwnFolders(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;

  // Where Pi's grep and find tools will look for rg and fd (terminal-search-tools.ts). Pi's own
  // start-up warnings about them stay; this one says how to install them.
  let notice = searchToolsNotice(
    missingSearchTools({
      platform: process.platform,
      path: process.env[Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH"],
      pathext: process.env.PATHEXT,
      binDir: path.join(agentDir, "bin"),
      isFile: (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false,
    }),
    process.platform,
  );

  const pi = await import("@earendil-works/pi-coding-agent");
  const header = usherHeader(pi.keyText);
  const userShell = await userShellExtension(runtime);
  const options = { profile: codingProfile, agentDir };

  // Builds the first session, and the next one each time the interface replaces it (/new,
  // /resume, /fork, /import): each with its own gate, starting in the profile's starting mode with
  // nothing allowed for the session, a continued session too. Each runs in the working directory
  // (`cwd`, where `usher code` started), never in the directory Pi offers from the session's file.
  const build: CreateAgentSessionRuntimeFactory = async ({ sessionManager: offered }): Promise<CreateAgentSessionRuntimeResult> => {
    const sessionManager = inWorkingDirectory(pi.SessionManager, offered, cwd);
    // A session with messages keeps the model it last used (Pi restores it); a new one gets Usher's default.
    const model = sessionManager.buildSessionContext().messages.length === 0 ? await defaultModel(runtime) : undefined;
    // The notice is shown once, in the first session.
    const extensions = [...terminalControls(codingProfile, { workingDirectory: cwd, alwaysOutside, header, notice }), userShell];
    notice = undefined;
    const session = await createPiSession(options, runtime, cwd, extensions, { sessionManager, model }, { bind: false });
    explainMissingKey(session, runtime, credentials);
    const services: AgentSessionServices = {
      cwd,
      agentDir,
      modelRuntime: runtime,
      settingsManager: session.settingsManager,
      resourceLoader: session.resourceLoader,
      diagnostics: [],
    };
    return { session, services, diagnostics: [], extensionsResult: session.resourceLoader.getExtensions() };
  };

  const first = await build({ cwd, agentDir, sessionManager: firstSession(pi.SessionManager, agentDir, cwd, continueLatest) });
  const host = new pi.AgentSessionRuntime(first.session, first.services, build);
  refuseBrowserImports(host, path.join(agentDir, browserProfile.sessionStore.dir));
  // Pi's built-in command list is read when the interface is created.
  quitAsUsher((await piSlashCommandsModule()).BUILTIN_SLASH_COMMANDS as unknown as Parameters<typeof quitAsUsher>[0]);
  const mode = new pi.InteractiveMode(host, { terminal });
  const { detectInstallChange } = await piConfigModule("detectInstallChange");
  leaveAsUsher(mode, host, { agentDir, cwd, detectInstallChange });
  settingsWithoutInstallTelemetry(mode);
  await mode.run();
}

/**
 * Pi answers a prompt to a model it finds no key for with "No API key found for <provider>", which
 * points at its own /login and documentation. When Usher knows why (the only key is stored as a
 * command, which Usher does not run, or no key exists), `session`'s prompt fails with Usher's
 * reason (model-options.ts credentialProblem, which also says how to replace a key stored as a
 * command, and names /login beside `usher login`) instead. Only Pi's own error is replaced, and only after Pi raised it: commands an
 * extension handles (such as /mode) never reach Pi's key check, so they are never held up. Any
 * other error is left as it is.
 */
export function explainMissingKey(
  session: AgentSession,
  runtime: ModelRuntime,
  credentials: { refusedSignIns(): Promise<readonly RefusedSignIn[]> },
): void {
  if (typeof session.prompt !== "function") throw new Error("Pi's AgentSession.prompt was not found where Usher expects it.");
  const prompt = session.prompt.bind(session);
  session.prompt = async (...args: Parameters<AgentSession["prompt"]>) => {
    try {
      return await prompt(...args);
    } catch (error) {
      if (!(error instanceof Error) || !/^No API key found for /.test(error.message)) throw error;
      // Usher's reason replaces Pi's only when it is worked out; otherwise Pi's error stands.
      let problem: string | undefined;
      try {
        problem = await credentialProblem(runtime, session.model, await credentials.refusedSignIns(), { fromInside: true });
      } catch {
        throw error;
      }
      if (!problem) throw error;
      throw new Error(problem);
    }
  };
}

/** What Usher prints when the user leaves the latest session of the working directory. */
export const RESUME_HINT = "To resume this session: usher code --continue";

/** Usher's warning in place of Pi's when the installation it runs from changed while it ran. */
export const INSTALL_CHANGED_WARNING =
  "Usher's installation changed while this session was running. Features that load code on demand can fail until you leave and start usher code again.";

/** Usher's wording in place of Pi's resume advice in a crash report: `usher code --continue` opens only the latest session. */
export const CRASH_RESUME_SAVED = "start usher code again (/resume lists this directory's sessions)";
export const CRASH_RESUME_UNSAVED = "start usher code";

/** The members of Pi 1.5.2's InteractiveMode (private there) that leaveAsUsher replaces. */
interface PiLeaving {
  shutdown(options?: { fromSignal?: boolean }): Promise<void>;
  maybeShowInstallChangeWarning(): boolean;
  showWarning(message: string): void;
  getCrashExtensionHint(error: unknown): string | undefined;
  crashReportInstructions(): string;
  updateTerminalTitle(): void;
  uncaughtCrash(error: unknown): void;
  showStatus(message: string): void;
  renderProjectTrustWarningIfNeeded(): void;
  suggestBugReport(): void;
  sessionManager: { getCwd(): string; getSessionName(): string | undefined };
  ui: { terminal: { setTitle(title: string): void } };
  chatContainer: { children: object[] };
}

/** The program the user is in, in the places Pi names its own. */
const PROGRAM_NAME = "usher code";
const ISSUES_URL = "https://github.com/norton77930/usher/issues";

/**
 * Pi's description of its `/quit` command names Pi (`Quit pi`). `commands` is Pi's list of built-in
 * slash commands, which the interface reads when it starts: call this before it is created. Throws
 * when the list has no `/quit`.
 */
export function quitAsUsher(commands: ReadonlyArray<{ name: string; description: string }>): void {
  const quit = commands.find((command) => command.name === "quit");
  if (!quit) throw new Error("Pi's /quit command was not found where Usher expects it.");
  quit.description = `Quit ${PROGRAM_NAME}`;
}

/**
 * Pi names its own program (`pi --session-dir … --session …`) when the user leaves (Ctrl+D, Ctrl+C
 * twice, /quit), in its warning that the installation changed while it ran, and in its crash
 * messages (`pi config`, `pi -ne`, `pi -r`); those commands do not exist without Pi and `pi
 * --session` would open the session without Usher's rules. Here:
 * - on leaving, Usher prints RESUME_HINT when, and only when, `usher code --continue` opens the
 *   session left: it is saved and is the latest of the working directory (not after /resume of an
 *   older one). Pi's line is then not printed: once the session is disposed, its manager reports
 *   itself unsaved, which is all Pi checks before naming it. Left by a signal, nothing is printed,
 *   as Pi prints nothing then. Looking the session up never fails the leaving: when the
 *   sessions cannot be listed, no hint is printed;
 * - the warning is INSTALL_CHANGED_WARNING, shown once, when Pi's own check (`detectInstallChange`)
 *   finds a change;
 * - the crash messages keep Pi's account of what failed, without the sentence naming Pi's
 *   commands (nothing is loaded from disk, so there is nothing for the user to disable), and
 *   advise starting usher code again and reporting at Usher's issue tracker, not Pi's /bug, with
 *   the crash details pasted into the issue (nothing is attached automatically), as does Pi's
 *   hint after an error that looks like a bug; the extension hint falls back to a plain sentence
 *   when it names the word pi;
 * - the tab title, the first line of a crash report, the crash noted at the next start and the
 *   /trust texts name usher code where Pi names its own program (quitAsUsher does the same for /quit).
 */
export function leaveAsUsher(
  mode: InstanceType<typeof import("@earendil-works/pi-coding-agent").InteractiveMode>,
  host: Pick<AgentSessionRuntime, "dispose" | "session">,
  { agentDir, cwd, detectInstallChange }: { agentDir: string; cwd: string; detectInstallChange: () => unknown },
): void {
  const pi = mode as unknown as PiLeaving;
  const members = [
    "shutdown",
    "maybeShowInstallChangeWarning",
    "showWarning",
    "getCrashExtensionHint",
    "crashReportInstructions",
    "updateTerminalTitle",
    "uncaughtCrash",
    "showStatus",
    "renderProjectTrustWarningIfNeeded",
    "suggestBugReport",
  ] as const;
  for (const name of members) {
    if (typeof pi[name] !== "function") throw new Error(`Pi's InteractiveMode.${name} was not found where Usher expects it.`);
  }
  // The fields the replacements read, checked as the members are: a test pins the texts they rewrite.
  const fields: Array<[string, boolean]> = [
    ["sessionManager", typeof pi.sessionManager === "object" && pi.sessionManager !== null],
    ["sessionManager.getCwd", typeof pi.sessionManager?.getCwd === "function"],
    ["sessionManager.getSessionName", typeof pi.sessionManager?.getSessionName === "function"],
    ["ui.terminal.setTitle", typeof pi.ui?.terminal?.setTitle === "function"],
    ["chatContainer.children", Array.isArray(pi.chatContainer?.children)],
  ];
  for (const [name, found] of fields) {
    if (!found) throw new Error(`Pi's InteractiveMode.${name} was not found where Usher expects it.`);
  }

  // Pi ignores every shutdown after the first, so only the first says whether this is a quit.
  let firstShutdown = true;
  let quitting = false;
  const shutdown = pi.shutdown.bind(mode);
  pi.shutdown = (options) => {
    if (firstShutdown) quitting = !options?.fromSignal;
    firstShutdown = false;
    return shutdown(options);
  };
  const dispose = host.dispose.bind(host);
  host.dispose = async () => {
    await dispose();
    const manager = host.session.sessionManager;
    try {
      // Pi's quit has stopped the interface before it disposes the session: the line is written below it.
      if (quitting && process.stdout.isTTY) {
        const reopened = manager.getSessionFile() !== undefined && latestStoredCodingSession(agentDir, cwd)?.id === manager.getSessionId();
        if (reopened) process.stdout.write(`${RESUME_HINT}
`);
      }
    } catch {
      // A hint is a courtesy: leaving goes on without it.
    } finally {
      manager.isPersisted = () => false;
    }
  };

  let warned = false;
  pi.maybeShowInstallChangeWarning = () => {
    if (warned) return true;
    if (!detectInstallChange()) return false;
    warned = true;
    pi.showWarning(INSTALL_CHANGED_WARNING);
    return true;
  };

  const extensionHint = pi.getCrashExtensionHint.bind(mode);
  pi.getCrashExtensionHint = (error) => {
    const hint = extensionHint(error);
    if (hint === undefined) return undefined;
    // Pi's hint ends with its advice to disable the extension with its own commands.
    const account = hint.slice(0, Math.max(0, hint.indexOf(" Try disabling")) || hint.length);
    return /\bpi\b/i.test(account) ? "A loaded extension may be involved." : account;
  };
  pi.crashReportInstructions = () =>
    `To report this crash: ${host.session.sessionFile ? `${CRASH_RESUME_SAVED}, then` : `${CRASH_RESUME_UNSAVED} and`} report it at ${ISSUES_URL}. Paste the crash details into the issue; they are printed above.`;

  // The tab title, as Pi sets it (its own symbol in place of the program's name).
  pi.updateTerminalTitle = () => {
    const folder = visible(path.basename(pi.sessionManager.getCwd()));
    const name = pi.sessionManager.getSessionName();
    pi.ui.terminal.setTitle(name ? `${PROGRAM_NAME} - ${visible(name)} - ${folder}` : `${PROGRAM_NAME} - ${folder}`);
  };

  // The header of a crash report goes to console.error just before Pi ends the process.
  const uncaughtCrash = pi.uncaughtCrash.bind(mode);
  pi.uncaughtCrash = (error) => {
    const write = console.error;
    console.error = (...args: unknown[]) => {
      const [first, ...rest] = args;
      write.call(console, typeof first === "string" ? first.replace(/^pi exiting due to uncaughtException:/, `${PROGRAM_NAME} exiting due to uncaughtException:`) : first, ...rest);
    };
    try {
      return uncaughtCrash(error);
    } finally {
      console.error = write;
    }
  };

  // Pi's own words, which name Pi (as the program) and its /bug. The crash line at the next start
  // carries the crash's message; Pi sends nothing "automatically" to Usher, so the user pastes it.
  const showWarning = pi.showWarning.bind(mode);
  pi.showWarning = (message) =>
    showWarning(
      message
        .replace(/^pi crashed on /, `${PROGRAM_NAME} crashed on `)
        .replace(/ Run \/bug to report it; the crash details are attached automatically\./, ` Report it at ${ISSUES_URL}; paste the crash details into the issue.`),
    );
  // The hint after an error that looks like a bug is built when drawn (as the /trust text below).
  // A child added without `build` is Pi's spacer, which has no text: it is left as it is. That Pi
  // still builds each of these lines in a ThemedText (which has `build`) is pinned by a test of
  // Pi's own source, so a Pi that drew them another way fails that test rather than showing them.
  const suggestBugReport = pi.suggestBugReport.bind(mode);
  pi.suggestBugReport = () => {
    const before = pi.chatContainer.children.length;
    suggestBugReport();
    for (const child of pi.chatContainer.children.slice(before)) {
      const build = (child as { build?: () => string }).build;
      if (typeof build === "function") {
        (child as { build: () => string }).build = () =>
          build().replace(/If this looks like a \S+ bug, \/bug sends a report to the developers\./, `If this looks like a bug in Usher, report it at ${ISSUES_URL}.`);
      }
    }
  };
  const showStatus = pi.showStatus.bind(mode);
  pi.showStatus = (message) => showStatus(message.startsWith("Saved trust decision:") ? restartUsher(message) : message);
  const renderTrustWarning = pi.renderProjectTrustWarningIfNeeded.bind(mode);
  pi.renderProjectTrustWarningIfNeeded = () => {
    const before = pi.chatContainer.children.length;
    renderTrustWarning();
    // Pi builds the warning's text again at each theme change, so the text is changed where it is built.
    for (const child of pi.chatContainer.children.slice(before)) {
      const build = (child as { build?: () => string }).build;
      if (typeof build === "function") (child as { build: () => string }).build = () => restartUsher(build());
    }
  };
}

/** The members of Pi 1.5.2's InteractiveMode (private there) that settingsWithoutInstallTelemetry reaches. */
interface PiSettings {
  showSettingsSelector(): void;
  showSelector(create: (done: () => void) => { component: object; dispose?: () => void }): void;
  editorContainer: { children: object[] };
}

/** The items of the settings list `selector` shows (Pi's list filters a copy only once the user searches). */
function settingsItems(selector: object | undefined): unknown[] | undefined {
  const items = typeof (selector as { getSettingsList?: unknown } | undefined)?.getSettingsList === "function"
    ? (selector as { getSettingsList(): { items?: unknown } }).getSettingsList().items
    : undefined;
  return Array.isArray(items) ? items : undefined;
}

const INSTALL_TELEMETRY_ID = "install-telemetry";

/**
 * Pi's /settings has an "Install telemetry" toggle. Usher keeps install telemetry off whatever the
 * session's settings say (adapter.ts createPiSession; only PI_TELEMETRY changes it), and Pi's
 * version ping is off with PI_OFFLINE, so the toggle would change nothing while its list showed it
 * on: it is taken out of the list each time /settings opens. Throws at start-up, before anything is
 * shown, when a member reached is missing or Pi's settings list has no toggle where Usher expects
 * it: the selector /settings would show is built once by Pi's own code and looked at, not shown.
 */
export function settingsWithoutInstallTelemetry(mode: InstanceType<typeof import("@earendil-works/pi-coding-agent").InteractiveMode>): void {
  const pi = mode as unknown as PiSettings;
  for (const member of ["showSettingsSelector", "showSelector"] as const) {
    if (typeof pi[member] !== "function") throw new Error(`Pi's InteractiveMode.${member} was not found where Usher expects it.`);
  }
  if (!Array.isArray(pi.editorContainer?.children)) throw new Error("Pi's InteractiveMode.editorContainer.children was not found where Usher expects it.");
  const showSettingsSelector = pi.showSettingsSelector.bind(mode);
  const showSelector = pi.showSelector;
  let built: object | undefined;
  pi.showSelector = (create) => {
    const created = create(() => undefined);
    built = created.component;
    created.dispose?.();
  };
  try {
    showSettingsSelector();
  } finally {
    pi.showSelector = showSelector;
  }
  if (!settingsItems(built)?.some((item) => (item as { id?: unknown } | null)?.id === INSTALL_TELEMETRY_ID)) {
    throw new Error("Pi's Install telemetry setting was not found where Usher expects it.");
  }
  pi.showSettingsSelector = () => {
    showSettingsSelector();
    // The selector is the component shown in the editor's place.
    const items = settingsItems(pi.editorContainer.children.find((child) => settingsItems(child) !== undefined));
    const index = items?.findIndex((item) => (item as { id?: unknown } | null)?.id === INSTALL_TELEMETRY_ID) ?? -1;
    if (index !== -1) items!.splice(index, 1);
  };
}

/** Pi's /trust texts end by telling the user to restart its program, `pi`. */
function restartUsher(text: string): string {
  return text.replace(/\b(restart )pi\b/i, `$1${PROGRAM_NAME}`);
}

/**
 * From here on, a program this process starts by name alone is found on PATH only. Pi starts rg,
 * fd and fdfind (at every start and on each grep and find, rg in the folder searched), git and
 * where by name alone, with Usher's whole environment; on Windows, Node would first take a program
 * of that name from the folder it is started in, such as one the working directory holds. Node
 * (libuv) skips that folder while this process's own environment has
 * NoDefaultCurrentDirectoryInExePath, read at each start, and the programs started inherit the
 * variable. A PATH entry that is itself relative (such as `.`) is still searched. Shell commands
 * (the shell tools, `!`) do not get it when Usher set it, so a `cmd /c gradlew` or a batch file's
 * `call setenv.bat` finds its own file as in the user's terminal: the shell itself is started by
 * its full path. One the user had set already stays as it is, for the commands too.
 */
export function findProgramsOnPathOnly(): void {
  if (process.platform === "win32") setForUsherOnly("NoDefaultCurrentDirectoryInExePath", "1");
}

/**
 * The session `offered` to the interface, run in the working directory `cwd`. Pi offers each
 * session it opens (/resume, /import, /fork of a part of the conversation) in the directory its
 * file's header names, which may be another directory's: such a session, by the path rule
 * (path-rule.ts sameDirectory), is opened again from its file with `cwd` in place of that
 * directory, its file and conversation unchanged. A branch not written yet (it holds no message)
 * starts empty at its file's place. Pi asks before a session whose header names a directory that
 * no longer exists is opened, offering to continue or fork it in the working directory.
 */
export function inWorkingDirectory(
  sessions: typeof import("@earendil-works/pi-coding-agent").SessionManager,
  offered: SessionManager,
  cwd: string,
): SessionManager {
  if (sameDirectory(offered.getCwd(), cwd)) return offered;
  const file = offered.getSessionFile();
  return file ? sessions.open(file, offered.getSessionDir(), cwd) : sessions.create(cwd, offered.getSessionDir());
}

/** What Pi's /import of a browser session is answered with. */
export const BROWSER_IMPORT_REFUSAL = "Usher does not import a browser session into the coding profile: each profile opens only its own sessions.";

/**
 * Pi's /import copies a session file into the current session's folder and opens it. A file in the
 * browser profile's store (`browserStore`), compared by the path rule (links, and on Windows 8.3
 * short names and letter case, resolved), is refused before anything is copied: the interface
 * shows BROWSER_IMPORT_REFUSAL and the import ends as cancelled (Pi ends the process on any error
 * it does not know). Pi asks to confirm the import first; it offers no earlier hook that sees the
 * file named. Any other file is imported as Pi does it.
 */
function refuseBrowserImports(host: AgentSessionRuntime, browserStore: string): void {
  const importFromJsonl = host.importFromJsonl.bind(host);
  host.importFromJsonl = async (inputPath, cwdOverride) => {
    if (!isIn(browserStore, importSourcePath(inputPath))) return importFromJsonl(inputPath, cwdOverride);
    const runner = host.session.extensionRunner;
    if (runner.hasUI()) runner.getUIContext().notify(BROWSER_IMPORT_REFUSAL, "error");
    return { cancelled: true };
  };
}

/**
 * The file Pi 1.5.2's /import reads for `input` (its resolvePath with default options, in
 * dist/utils/paths.js): a Git Bash, MSYS, Cygwin or WSL drive path read as a Windows path on
 * Windows, a leading `~` as the home directory, a file URL as its path, then made absolute against
 * this process's directory.
 */
function importSourcePath(input: string): string {
  let normalized = input;
  if (process.platform === "win32" && normalized.startsWith("/") && !normalized.startsWith("//") && !normalized.includes("\\")) {
    const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(normalized);
    if (match) normalized = `${match[1]!.toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  if (normalized === "~") normalized = os.homedir();
  else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) normalized = path.join(os.homedir(), normalized.slice(2));
  else if (/^file:\/\//.test(normalized)) normalized = fileURLToPath(normalized);
  return path.resolve(normalized);
}

/**
 * Whether the existing file `file` lies in `folder`, by the path rule (path-rule.ts isInside).
 * False when it cannot be resolved: a file that cannot be found is left to Pi, which reports it.
 */
function isIn(folder: string, file: string): boolean {
  return fs.existsSync(file) && isInside(folder, file);
}

/**
 * The interface's first session, in the working directory's folder of the coding store, where
 * the sessions the interface starts later (/new, /fork) go too, so Pi's /resume lists this
 * directory's coding sessions only:
 * - with `continueLatest`, the latest coding session of the directory (session-store.ts), checked
 *   whole first, as Pi silently starts a new session over an empty file and skips lines it cannot
 *   parse;
 * - otherwise, or when the directory has none, a new session as Pi starts one on /new: written
 *   once it holds a reply, so a start with nothing asked leaves no session for --continue to find.
 */
function firstSession(
  sessions: typeof import("@earendil-works/pi-coding-agent").SessionManager,
  agentDir: string,
  cwd: string,
  continueLatest: boolean,
): SessionManager {
  const dir = newSessionDir(agentDir, codingProfile.sessionStore, cwd);
  const latest = continueLatest ? latestStoredCodingSession(agentDir, cwd) : undefined;
  if (!latest) return sessions.create(cwd, dir);
  let text: string;
  try {
    text = fs.readFileSync(latest.file, "utf8");
  } catch {
    throw new StoredSessionError("its file cannot be read");
  }
  const problem = sessionFileProblem(text, latest.id);
  if (problem) throw new StoredSessionError(`its file is damaged (${problem})`);
  return sessions.open(latest.file, dir, cwd);
}

/**
 * The interface's start-up header in place of Pi's, which tells the user Pi can explain itself
 * from its documentation (not shipped with Usher). Two lines, each cut to the width.
 */
function usherHeader(keyText: typeof import("@earendil-works/pi-coding-agent").keyText): HeaderFactory {
  const version = usherVersion();
  const fit = (line: string, width: number) => {
    const chars = [...line];
    if (chars.length <= width) return line;
    return width < 1 ? "" : `${chars.slice(0, width - 1).join("")}…`;
  };
  return (_tui, theme) => ({
    render(width: number): string[] {
      const hints = [
        `${keyText("app.interrupt")} interrupt`,
        `${keyText("app.clear")}/${keyText("app.exit")} clear/exit`,
        "/ commands",
        "! shell",
        `${MODE_SHORTCUT} or /mode change mode`,
      ].join(" · ");
      return [theme.fg("accent", fit(`Usher ${version}, coding profile`, width)), theme.fg("dim", fit(hints, width))];
    },
    invalidate(): void {},
  });
}
