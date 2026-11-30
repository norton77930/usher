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
//   notice says how to install them (terminal-search-tools.ts).
// - Pi's own directory (its log directory, keybindings and the other files the interface reads or
//   writes there) is Usher's, never ~/.pi/agent. Pi's auth file stays where `usher login` writes it.
// - Sessions live in the working directory's folder of the coding store, the first one (a new one,
//   or with --continue the latest) and those Pi starts from inside (/new, /fork), so Pi's /resume
//   lists only that folder: this directory's coding sessions.
// - Pi's /login offers and starts only the sign-ins Usher uses (sign-ins.ts signInsFromInside), as
//   Usher (sign-ins.ts USHER_SIGN_IN_IDENTITY).
import fs from "node:fs";
import path from "node:path";
import type {
  AgentSessionServices,
  CreateAgentSessionRuntimeFactory,
  CreateAgentSessionRuntimeResult,
  InteractiveModeOptions,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createPiSession, sessionFileProblem, usherOwnFolders } from "./adapter.ts";
import { defaultModel } from "./model-options.ts";
import { usherHome } from "./paths.ts";
import { codingProfile } from "./profile.ts";
import { latestStoredCodingSession, newSessionDir } from "./session-store.ts";
import { userShellExtension } from "./shell-env.ts";
import { openUsherModels } from "./sign-ins.ts";
import { MODE_SHORTCUT, terminalControls, type HeaderFactory } from "./terminal-controls.ts";
import { missingSearchTools, searchToolsNotice } from "./terminal-search-tools.ts";
import { usherVersion } from "./version.ts";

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
  // Read by Pi when the model runtime is created (no catalogue requests) and by the interface.
  process.env.PI_OFFLINE = "1";
  process.env.PI_SKIP_VERSION_CHECK = "1";
  // Pi's auth file is found here, in PI_CODING_AGENT_DIR or ~/.pi/agent as for `usher login`, and
  // its path is kept by the runtime's credential store: the variable can change afterwards. Pi's
  // /login signs in through this runtime, so it offers and starts only the sign-ins Usher uses.
  const { runtime } = await openUsherModels({ signInsFromInside: true });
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
  // /resume, /fork): each with its own gate, starting in the profile's starting mode with nothing
  // allowed for the session, a continued session too.
  const build: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager }): Promise<CreateAgentSessionRuntimeResult> => {
    // A session with messages keeps the model it last used (Pi restores it); a new one gets Usher's default.
    const model = sessionManager.buildSessionContext().messages.length === 0 ? await defaultModel(runtime) : undefined;
    // The notice is shown once, in the first session.
    const extensions = [...terminalControls(codingProfile, { workingDirectory: cwd, alwaysOutside, header, notice }), userShell];
    notice = undefined;
    const session = await createPiSession(options, runtime, cwd, extensions, { sessionManager, model }, { bind: false });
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
  await new pi.InteractiveMode(host, { terminal }).run();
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
