// The terminal interface (`usher code`'s terminal.ts) on a scripted terminal with a scripted model,
// run as its own process (terminal-fixture.ts) in temporary directories, never the user's.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codingProfile } from "../src/profile.ts";
import { newSessionDir, workingDirectoryKey } from "../src/session-store.ts";
import { INSTALL_CHANGED_WARNING, inWorkingDirectory, leaveAsUsher, quitAsUsher, settingsWithoutInstallTelemetry } from "../src/terminal.ts";
import { tempDir } from "./harness.ts";

const FIXTURE = fileURLToPath(new URL("./terminal-fixture.ts", import.meta.url));

test("a session whose file names another directory is opened in the working directory, its conversation kept", async (t) => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const base = tempDir("terminal-cwd");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [here, there, store] = ["here", "there", "store"].map((name) => path.join(base, name));
  for (const dir of [here, there]) fs.mkdirSync(dir);
  const made = SessionManager.create(there, store);
  made.appendMessage({ role: "user", content: "asked there", timestamp: Date.now() });
  const file = made.getSessionFile()!;

  const moved = inWorkingDirectory(SessionManager, SessionManager.open(file, store), here);
  assert.equal(moved.getCwd(), path.resolve(here));
  assert.equal(moved.getSessionFile(), file);
  assert.equal(moved.buildSessionContext().messages.length, 1, "the conversation is kept");

  // The same directory, written in another letter case: left as it is.
  const same = SessionManager.open(file, store, process.platform === "win32" ? here.toUpperCase() : here);
  assert.equal(inWorkingDirectory(SessionManager, same, here), same);
  // The same directory through a link (a junction on Windows): left as it is.
  const link = path.join(base, "link-to-here");
  fs.symlinkSync(here, link, "junction");
  const linked = SessionManager.open(file, store, link);
  assert.equal(inWorkingDirectory(SessionManager, linked, here), linked);

  // A file naming a directory that no longer exists runs here too.
  fs.rmSync(there, { recursive: true });
  assert.equal(inWorkingDirectory(SessionManager, SessionManager.open(file, store), here).getCwd(), path.resolve(here));
});

test("on Windows, a session whose file names the working directory by its long name is left as it is where the 8.3 short name is used", { skip: process.platform !== "win32" && "8.3 short names are Windows'" }, async (t) => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const base = fs.realpathSync.native(tempDir("terminal-cwd"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const here = path.join(base, "long-directory-name");
  fs.mkdirSync(here);
  const short = shortPath(here);
  if (short === here) {
    t.skip("no 8.3 short name differs from the long name here (8.3 names may be off on this volume)");
    return;
  }
  const store = path.join(base, "store");
  const made = SessionManager.create(here, store);
  made.appendMessage({ role: "user", content: "asked here", timestamp: Date.now() });

  const named = SessionManager.open(made.getSessionFile()!, store, here);
  assert.equal(inWorkingDirectory(SessionManager, named, short), named);
});

/** The 8.3 short form of the existing path `p`, as cmd.exe reports it (the long form where a part has no short name). */
function shortPath(p: string): string {
  const command = `"for %I in ("${fs.realpathSync.native(p)}") do @echo %~sI"`;
  return spawnSync("cmd.exe", ["/d", "/s", "/c", command], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
}

test("the terminal interface holds an edit at a menu, rejects and allows it, and follows mode changes by /mode and the shortcut", { timeout: 180_000 }, async (t) => {
  const base = tempDir("terminal");
  const home = path.join(base, "home");
  const cwd = path.join(base, "work");
  for (const dir of [home, cwd, path.join(base, "empty-path")]) fs.mkdirSync(dir, { recursive: true });
  const report = path.join(base, "report.json");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // PI_OFFLINE not set by the user, PI_SKIP_VERSION_CHECK and PI_CODING_AGENT_DIR set.
  const { PI_OFFLINE: _, ...inherited } = process.env;
  const env = { ...inherited, HOME: home, USERPROFILE: home, PI_SKIP_VERSION_CHECK: "no", PI_CODING_AGENT_DIR: path.join(home, "pi-agent"), USHER_HOME: path.join(home, "usher") };
  const child = spawn(process.execPath, [FIXTURE, report], { cwd, stdio: ["ignore", "pipe", "pipe"], env });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (output += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (output += d));
  t.after(() => child.kill("SIGKILL"));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.ok(fs.existsSync(report), `no report (exit ${code}); output:\n${output}`);
  const seen = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(seen.failed, undefined, `${seen.failed}\nscreen:\n${seen.screen}`);
  assert.equal(seen.runFailed, undefined);

  // A shell command of `usher code` sees none of the Pi variables Usher set for its own Pi (here
  // PI_OFFLINE), and the values the user had set for the others.
  assert.equal(seen.piVariables, `PI_OFFLINE=[] PI_SKIP_VERSION_CHECK=[no] PI_CODING_AGENT_DIR=[${path.join(home, "pi-agent")}]`);
  assert.equal(seen.header, true, "Usher's header");
  assert.equal(seen.piDocsLine, false, "Pi's line about explaining itself is gone");
  assert.equal(seen.notice, true, "the missing rg and fd are named");
  assert.deepEqual(seen.firstMenu, { path: true, cancel: true, file: "one\n" }, "the edit is held at the menu");
  assert.equal(seen.afterReject, "one\n", "a rejected edit leaves the file unchanged");
  assert.equal(seen.secondMenu, true, "the second menu is the second edit's");
  assert.equal(seen.afterAllow, "two\n", "an allowed edit changes it");
  assert.deepEqual(seen.autoEdit, { editAsked: false, file: "three\n", command: true, forSession: true }, "auto-edit: the edit ran unasked, the shell command asks, offering the session allowance");
  assert.deepEqual(seen.afterCancel, { file: "three\n", pendingResponses: 2 }, "cancel ended the turn: the command did not run and the model was not asked again");
  assert.deepEqual(seen.fullAuto, { asked: false, outside: "out\n" }, "full auto: a write outside the working directory ran unasked");
  assert.deepEqual(seen.network, [], "no connection left the machine");
  // Pi's own files (here the session) went to Usher's home; the Pi directory the test gave holds
  // nothing of Pi's own (the auth file is created only on the first write, and nothing here
  // signs in), and nothing is under ~/.pi.
  assert.deepEqual(seen.piDirFiles, []);
  // The session is named as Pi names those it starts (<timestamp>_<id>.jsonl), in the working directory's folder.
  assert.ok(seen.usherPiDirFiles.some((file: string) => /^coding-sessions\/work-[0-9a-f]+\/[\dT-]+Z_[0-9a-f-]+\.jsonl$/.test(file)), seen.usherPiDirFiles.join(", "));
  assert.ok(!fs.existsSync(path.join(home, ".pi")), "nothing under ~/.pi");
});

const QUIT_FIXTURE = fileURLToPath(new URL("./terminal-quit-fixture.ts", import.meta.url));

test("leaving the terminal interface names no Pi command: the latest session gets usher code --continue, another session nothing", { timeout: 180_000 }, async (t) => {
  const base = tempDir("terminal-quit");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const leave = async (run: "latest" | "older") => {
    const home = path.join(base, run, "home");
    const cwd = path.join(base, run, "work");
    for (const dir of [home, cwd]) fs.mkdirSync(dir, { recursive: true });
    const child = spawn(process.execPath, [QUIT_FIXTURE, run], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, "pi-agent"), USHER_HOME: path.join(home, "usher") },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    t.after(() => child.kill("SIGKILL"));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(code, 0, `${run}: exit ${code}; stderr:\n${stderr}`);
    return stdout.replace(/\x1b\[[0-9;]*m/g, "");
  };

  const latest = await leave("latest");
  assert.doesNotMatch(latest, /\bpi\b.*--session/, "no Pi command");
  assert.equal(latest.trim(), "To resume this session: usher code --continue");

  const older = await leave("older");
  assert.doesNotMatch(older, /\bpi\b.*--session/, "no Pi command");
  assert.equal(older.trim(), "", "nothing claims to resume a session --continue would not open");
});

test("Pi's warning that the installation changed names Usher, not a Pi command, and is shown once", () => {
  const shown: string[] = [];
  let changed: object | undefined;
  const mode = leavingFakes(undefined, "id").mode;
  mode.showWarning = (message: string) => void shown.push(message);
  const host = { dispose: async () => {}, session: {} };
  leaveAsUsher(mode as never, host as never, { agentDir: "unused", cwd: "unused", detectInstallChange: () => changed });

  assert.equal(mode.maybeShowInstallChangeWarning(), false, "no change: nothing shown");
  changed = { kind: "removed" };
  assert.equal(mode.maybeShowInstallChangeWarning(), true);
  assert.equal(mode.maybeShowInstallChangeWarning(), true);
  assert.deepEqual(shown, [INSTALL_CHANGED_WARNING]);
});

/** A stand-in for Pi's interactive mode and runtime host, as far as leaveAsUsher reaches them; Pi ignores a second shutdown. */
function leavingFakes(sessionFile: string | undefined, id: string) {
  let shuttingDown = false;
  let persisted = true;
  const mode = {
    async shutdown(_options?: { fromSignal?: boolean }) {
      if (shuttingDown) return;
      shuttingDown = true;
    },
    maybeShowInstallChangeWarning: () => false,
    showWarning: (_message: string) => {},
    getCrashExtensionHint: (_error: unknown): string | undefined => undefined,
    crashReportInstructions: () => "",
    // Pi 1.5.2's own texts, as far as leaveAsUsher reaches them.
    ui: { terminal: { setTitle: (_title: string) => {} } },
    sessionManager: { getCwd: () => path.join("some", "folder"), getSessionName: (): string | undefined => undefined },
    chatContainer: { children: [] as Array<{ build?: () => string }> },
    updateTerminalTitle(this: { ui: { terminal: { setTitle(title: string): void } }; sessionManager: { getCwd(): string; getSessionName(): string | undefined } }) {
      const folder = path.basename(this.sessionManager.getCwd());
      const name = this.sessionManager.getSessionName();
      this.ui.terminal.setTitle(name ? `π - ${name} - ${folder}` : `π - ${folder}`);
    },
    uncaughtCrash(error: unknown) {
      console.error("pi exiting due to uncaughtException:");
      console.error(error);
    },
    renderProjectTrustWarningIfNeeded(this: { chatContainer: { children: Array<{ build?: () => string }> } }) {
      this.chatContainer.children.push({ build: () => "This project is not trusted. Project .pi resources and packages are ignored. Use /trust to save a trust decision, then restart pi." });
    },
    showStatus: (_message: string) => {},
    // Pi 1.5.2's hint after an error that looks like a bug: a themed line, built when it is drawn.
    suggestBugReport(this: { chatContainer: { children: Array<{ build?: () => string }> } }) {
      this.chatContainer.children.push({ build: () => "\x1b[2mIf this looks like a pi bug, /bug sends a report to the developers.\x1b[0m" });
    },
  };
  const sessionManager = { getSessionFile: () => sessionFile, getSessionId: () => id, isPersisted: () => persisted };
  const host = { dispose: async () => {}, session: { sessionManager, sessionFile } };
  return { mode, host, sessionManager, persisted: () => persisted, setPersisted: (value: boolean) => (persisted = value) };
}

/** Runs `body` with stdout reporting itself as a terminal, and returns what it wrote of Usher's resume hint. */
async function resumeHintsWritten(body: () => Promise<void>): Promise<string[]> {
  const written: string[] = [];
  const write = process.stdout.write;
  const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === "string" && chunk.startsWith("To resume")) {
      written.push(chunk);
      return true;
    }
    return (write as (...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  try {
    await body();
  } finally {
    process.stdout.write = write;
    if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
  return written;
}

test("leaving never fails because the sessions cannot be listed: dispose resolves, no hint is printed, the session reports itself unsaved", async (t) => {
  const base = tempDir("terminal-leave");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const agentDir = path.join(base, "agent");
  const cwd = path.join(base, "work");
  // A plain file where the working directory's folder of sessions should be: listing it fails with ENOTDIR.
  const group = newSessionDir(agentDir, codingProfile.sessionStore, cwd);
  fs.mkdirSync(path.dirname(group), { recursive: true });
  fs.writeFileSync(group, "not a folder");

  const fakes = leavingFakes("file.jsonl", "id");
  leaveAsUsher(fakes.mode as never, fakes.host as never, { agentDir, cwd, detectInstallChange: () => undefined });
  const hints = await resumeHintsWritten(async () => {
    await fakes.mode.shutdown();
    await fakes.host.dispose();
  });
  assert.deepEqual(hints, []);
  assert.equal(fakes.sessionManager.isPersisted(), false);
});

test("leaving by a signal prints nothing and does not look at the sessions, even when a second, ignored, quit follows", async (t) => {
  const base = tempDir("terminal-signal");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const agentDir = path.join(base, "agent");
  const cwd = path.join(base, "work");
  const id = "01900000-0000-7000-8000-000000000001";
  const group = newSessionDir(agentDir, codingProfile.sessionStore, cwd);
  fs.mkdirSync(group, { recursive: true });
  const file = path.join(group, `${id}.jsonl`);
  fs.writeFileSync(file, "");

  const left = async (...shutdowns: Array<{ fromSignal?: boolean } | undefined>) => {
    const fakes = leavingFakes(file, id);
    leaveAsUsher(fakes.mode as never, fakes.host as never, { agentDir, cwd, detectInstallChange: () => undefined });
    const hints = await resumeHintsWritten(async () => {
      for (const options of shutdowns) await fakes.mode.shutdown(options);
      await fakes.host.dispose();
    });
    assert.equal(fakes.sessionManager.isPersisted(), false);
    return hints;
  };
  assert.deepEqual(await left(undefined), ["To resume this session: usher code --continue\n"], "a quit of the latest session prints the hint");
  assert.deepEqual(await left({ fromSignal: true }), [], "a signal prints nothing");
  assert.deepEqual(await left({ fromSignal: true }, undefined), [], "a quit after a signal is ignored by Pi, so it prints nothing");
});

test("Pi's crash messages shown inside Usher name no Pi command", () => {
  const fakes = leavingFakes("file.jsonl", "id");
  // Pi's own wording, as Pi 1.5.2 writes it.
  fakes.mode.getCrashExtensionHint = () => "A stack frame came from loaded extension `x`, which may be involved. Try disabling it with `pi config`, or run `pi -ne` to confirm.";
  fakes.mode.crashReportInstructions = () => "To report this crash: run `pi -r` to resume the session, then run /bug.";
  leaveAsUsher(fakes.mode as never, fakes.host as never, { agentDir: "unused", cwd: "unused", detectInstallChange: () => undefined });

  const shown = [fakes.mode.getCrashExtensionHint(new Error("x")), fakes.mode.crashReportInstructions()];
  assert.match(shown[0] ?? "", /loaded extension `x`/, "the extension named is kept");
  assert.match(shown[1] ?? "", /usher code/);
  for (const text of shown) assert.doesNotMatch(text ?? "", /\bpi\b/i, text);
  // Pi has no hint to give, and the session was never saved: no hint, and no resume advice.
  const none = leavingFakes(undefined, "id");
  leaveAsUsher(none.mode as never, none.host as never, { agentDir: "unused", cwd: "unused", detectInstallChange: () => undefined });
  assert.equal(none.mode.getCrashExtensionHint(new Error("x")), undefined);
  assert.doesNotMatch(none.mode.crashReportInstructions(), /\bpi\b/i);
});

const ISSUES = "https://github.com/norton77930/usher/issues";
const NO_INSTALL_CHANGE = { agentDir: "unused", cwd: "unused", detectInstallChange: () => undefined };

test("the crash advice points at Usher's issue tracker, not Pi's /bug", () => {
  for (const sessionFile of ["file.jsonl", undefined]) {
    const fakes = leavingFakes(sessionFile, "id");
    fakes.mode.crashReportInstructions = () => "To report this crash: start pi and run /bug. The crash details are attached automatically.";
    leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE);
    const advice = fakes.mode.crashReportInstructions();
    assert.match(advice, new RegExp(`report it at ${ISSUES.replaceAll(".", "\\.")}`), advice);
    assert.doesNotMatch(advice, /\/bug/, advice);
    assert.match(advice, /paste the crash details into the issue/i, advice);
    assert.doesNotMatch(advice, /attached automatically/, advice);
  }
});

test("Pi's hint after an error that looks like a bug points at Usher's issue tracker, not /bug, and keeps Pi's styling", () => {
  const fakes = leavingFakes("file.jsonl", "id");
  leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE);
  fakes.mode.suggestBugReport();
  const built = fakes.mode.chatContainer.children.map((child) => child.build?.() ?? "");
  assert.deepEqual(built, [`\x1b[2mIf this looks like a bug in Usher, report it at ${ISSUES}.\x1b[0m`]);
});

test("the crash hint of an extension is cut only for the word pi, not for a name that holds pi", () => {
  const hintFor = (name: string) => {
    const fakes = leavingFakes("file.jsonl", "id");
    fakes.mode.getCrashExtensionHint = () => `A stack frame came from loaded extension \`${name}\`, which may be involved. Try disabling it with \`pi config\`, or run \`pi -ne\` to confirm.`;
    leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE);
    return fakes.mode.getCrashExtensionHint(new Error("x"));
  };
  assert.equal(hintFor("epic-pipeline"), "A stack frame came from loaded extension `epic-pipeline`, which may be involved.");
  assert.equal(hintFor("Pi-tools"), "A loaded extension may be involved.", "the word pi, in any case, falls back to the plain hint");
});

test("the terminal tab title names usher code and the folder (and the session's name), not Pi's symbol", () => {
  const fakes = leavingFakes("file.jsonl", "id");
  const titles: string[] = [];
  fakes.mode.ui.terminal.setTitle = (title) => void titles.push(title);
  leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE);
  fakes.mode.updateTerminalTitle();
  fakes.mode.sessionManager.getSessionName = () => "my session";
  fakes.mode.updateTerminalTitle();
  assert.deepEqual(titles, ["usher code - folder", "usher code - my session - folder"]);
});

test("the tab title shows a bidi control in the folder or the session's name as a visible escape", () => {
  const fakes = leavingFakes("file.jsonl", "id");
  const titles: string[] = [];
  fakes.mode.ui.terminal.setTitle = (title) => void titles.push(title);
  fakes.mode.sessionManager.getCwd = () => path.join("some", "fol\u202eder");
  leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE);
  fakes.mode.updateTerminalTitle();
  fakes.mode.sessionManager.getSessionName = () => "na\u2066me\u200f";
  fakes.mode.updateTerminalTitle();
  assert.deepEqual(titles, ["usher code - fol\\u202eder", "usher code - na\\u2066me\\u200f - fol\\u202eder"]);
});

test("the crash header lines name usher code, the rest of Pi's text is kept", () => {
  const fakes = leavingFakes("file.jsonl", "id");
  const shown: string[] = [];
  fakes.mode.showWarning = (message) => void shown.push(message);
  leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE);

  const crash = new Error("boom");
  const printed: unknown[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => void printed.push(...args);
  try {
    fakes.mode.uncaughtCrash(crash);
  } finally {
    console.error = consoleError;
  }
  assert.deepEqual(printed, ["usher code exiting due to uncaughtException:", crash]);

  // What Pi shows at the next start (1.5.2): its crash line, ending with its advice to run /bug.
  fakes.mode.showWarning("pi crashed on 1/2/2026, 3:04:05 PM (boom). Run /bug to report it; the crash details are attached automatically.");
  fakes.mode.showWarning("another warning that says pi crashed on nothing");
  assert.deepEqual(shown, [
    `usher code crashed on 1/2/2026, 3:04:05 PM (boom). Report it at ${ISSUES}; paste the crash details into the issue.`,
    "another warning that says pi crashed on nothing",
  ]);
});

test("/trust says to restart usher code, in the warning under a project that is not trusted and in the status after the decision", () => {
  const fakes = leavingFakes("file.jsonl", "id");
  const statuses: string[] = [];
  fakes.mode.showStatus = (message) => void statuses.push(message);
  leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE);

  fakes.mode.renderProjectTrustWarningIfNeeded();
  const built = fakes.mode.chatContainer.children.map((child) => child.build?.() ?? "");
  assert.deepEqual(built, ["This project is not trusted. Project .pi resources and packages are ignored. Use /trust to save a trust decision, then restart usher code."]);

  fakes.mode.showStatus("Saved trust decision: trusted. Restart pi for this to take effect.");
  fakes.mode.showStatus("some other status that says Restart pi");
  assert.deepEqual(statuses, ["Saved trust decision: trusted. Restart usher code for this to take effect.", "some other status that says Restart pi"]);
});

test("/quit is described as quitting usher code", () => {
  const commands = [
    { name: "settings", description: "Open settings menu" },
    { name: "quit", description: "Quit pi" },
  ];
  quitAsUsher(commands);
  assert.deepEqual(commands, [
    { name: "settings", description: "Open settings menu" },
    { name: "quit", description: "Quit usher code" },
  ]);
  assert.throws(() => quitAsUsher([{ name: "settings", description: "Open settings menu" }]), /\/quit.*was not found/);
});

const REPLACED_MEMBERS = [
  "shutdown",
  "maybeShowInstallChangeWarning",
  "showWarning",
  "getCrashExtensionHint",
  "crashReportInstructions",
  "updateTerminalTitle",
  "uncaughtCrash",
  "renderProjectTrustWarningIfNeeded",
  "showStatus",
  "suggestBugReport",
] as const;

test("start-up fails, naming the member, when a member of Pi's interactive mode that Usher replaces is missing", () => {
  for (const name of REPLACED_MEMBERS) {
    const fakes = leavingFakes("file.jsonl", "id");
    delete (fakes.mode as Record<string, unknown>)[name];
    assert.throws(() => leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE), new RegExp(`InteractiveMode\\.${name} was not found`), name);
  }
  // The fields the replacements read.
  const fieldsMissing: Array<[string, (mode: Record<string, unknown>) => void]> = [
    ["sessionManager", (mode) => delete mode.sessionManager],
    ["sessionManager.getSessionName", (mode) => (mode.sessionManager = { getCwd: () => "folder" })],
    ["ui.terminal.setTitle", (mode) => (mode.ui = { terminal: {} })],
    ["chatContainer.children", (mode) => (mode.chatContainer = {})],
  ];
  for (const [name, remove] of fieldsMissing) {
    const fakes = leavingFakes("file.jsonl", "id");
    remove(fakes.mode as unknown as Record<string, unknown>);
    assert.throws(() => leaveAsUsher(fakes.mode as never, fakes.host as never, NO_INSTALL_CHANGE), new RegExp(`InteractiveMode\\.${name.replaceAll(".", "\\.")} was not found`), name);
  }
});

test("Pi's own texts still hold the words Usher's rewrites look for, each line built where Usher rebuilds it", async () => {
  const pi = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  const source = (file: string) => fs.readFileSync(path.join(pi, file), "utf8");
  const { piConfigModule } = await import("../src/pi-internals.ts");
  assert.equal((await piConfigModule()).APP_NAME, "pi", "Pi's program name, which the rewrites match as pi");

  const mode = source("modes/interactive/interactive-mode.js");
  for (const text of [
    // getCrashExtensionHint: the account is cut where Pi's advice starts.
    "which may be involved. Try disabling ${pronoun} with",
    // uncaughtCrash, showWarning (the crash noted at the next start).
    "console.error(`${APP_NAME} exiting due to uncaughtException:`)",
    "this.showWarning(`${APP_NAME} crashed on ${when} (${crash.message}). Run /bug to report it; the crash details are attached automatically.`)",
    // suggestBugReport and renderProjectTrustWarningIfNeeded: a ThemedText, whose build Usher wraps.
    'new ThemedText(() => theme.fg("muted", `If this looks like a ${APP_NAME} bug, /bug sends a report to the developers.`)',
    "new ThemedText(() => theme.fg(\"warning\", `This project is not trusted. Project ${CONFIG_DIR_NAME} resources and packages are ignored. Use /trust to save a trust decision, then restart pi.`)",
    // showStatus after /trust.
    "this.showStatus(`Saved trust decision: ${selection.trusted ? \"trusted\" : \"untrusted\"}. Restart ${APP_NAME} for this to take effect.`)",
  ]) {
    assert.ok(mode.includes(text), text);
  }
  // settingsWithoutInstallTelemetry: the toggle's id, and a list that shows its items array itself until searched.
  assert.ok(source("modes/interactive/components/settings-selector.js").includes('id: "install-telemetry",'));
  const tui = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-tui")));
  assert.match(fs.readFileSync(path.join(tui, "components/settings-list.js"), "utf8"), /this\.items = items;\s+this\.filteredItems = items;/);
});

test("Pi's interactive mode still has every member Usher replaces, and its /quit command", async () => {
  const pi = await import("@earendil-works/pi-coding-agent");
  const prototype = pi.InteractiveMode.prototype as unknown as Record<string, unknown>;
  for (const name of [...REPLACED_MEMBERS, "showSettingsSelector", "showSelector"]) assert.equal(typeof prototype[name], "function", name);
  // settingsWithoutInstallTelemetry reads the selector /settings builds through its list.
  assert.equal(typeof pi.SettingsSelectorComponent.prototype.getSettingsList, "function", "SettingsSelectorComponent.getSettingsList");
  const { piSlashCommandsModule } = await import("../src/pi-internals.ts");
  const { BUILTIN_SLASH_COMMANDS } = await piSlashCommandsModule();
  assert.ok(BUILTIN_SLASH_COMMANDS.some((command) => command.name === "quit"));
});

/**
 * A stand-in for Pi 1.5.2's interactive mode as far as settingsWithoutInstallTelemetry reaches it:
 * /settings builds its selector, whose list holds `items`, and shows it in the editor's place
 * (showSelector).
 */
function settingsFakes() {
  const items = [
    { id: "collapse-changelog", label: "Collapse changelog" },
    { id: "install-telemetry", label: "Install telemetry" },
    { id: "default-project-trust", label: "Default project trust" },
  ];
  type Fake = { editorContainer: { children: object[] }; showSelector(create: (done: () => void) => { component: object; focus: object }): void };
  const mode = {
    editorContainer: { children: [] as object[] },
    showSelector(this: Fake, create: (done: () => void) => { component: object; focus: object }) {
      this.editorContainer.children = [create(() => undefined).component];
    },
    showSettingsSelector(this: Fake) {
      this.showSelector(() => {
        const list = { items, filteredItems: items };
        return { component: { getSettingsList: () => list }, focus: list };
      });
    },
  };
  return { mode, items };
}

test("Pi's /settings shows no install telemetry toggle: Usher keeps it off", () => {
  const { mode, items } = settingsFakes();
  settingsWithoutInstallTelemetry(mode as never);
  assert.deepEqual(mode.editorContainer.children, [], "nothing is shown at start-up");

  mode.showSettingsSelector();
  assert.deepEqual(items.map((item) => item.id), ["collapse-changelog", "default-project-trust"]);
  assert.equal(mode.editorContainer.children.length, 1, "the selector is shown");
});

test("start-up fails, before anything is shown, when a member settingsWithoutInstallTelemetry reaches is missing or the settings list has no toggle", () => {
  for (const missing of ["showSettingsSelector", "showSelector", "editorContainer"] as const) {
    const { mode } = settingsFakes();
    delete (mode as Record<string, unknown>)[missing];
    assert.throws(() => settingsWithoutInstallTelemetry(mode as never), new RegExp(`InteractiveMode\\.${missing}.* was not found`), missing);
  }
  const { mode, items } = settingsFakes();
  items.splice(1, 1);
  assert.throws(() => settingsWithoutInstallTelemetry(mode as never), /Install telemetry setting was not found/);
  assert.deepEqual(mode.editorContainer.children, [], "nothing was shown");

  const noList = settingsFakes().mode;
  noList.showSettingsSelector = function (this: typeof noList) {
    this.showSelector(() => ({ component: {}, focus: {} }));
  };
  assert.throws(() => settingsWithoutInstallTelemetry(noList as never), /Install telemetry setting was not found/);
  assert.deepEqual(noList.editorContainer.children, [], "nothing was shown");
});

const CONTINUE_FIXTURE =fileURLToPath(new URL("./terminal-continue-fixture.ts", import.meta.url));

test("usher code --continue shows the latest conversation and continues it in ask mode with nothing allowed; /model, /login, /resume and /import follow Usher's rules", { timeout: 300_000 }, async (t) => {
  const base = tempDir("terminal-continue");
  const home = path.join(base, "home");
  const cwd = path.join(base, "work");
  for (const dir of [home, cwd]) fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const usherHome = path.join(home, "usher");
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, "pi-agent"), USHER_HOME: usherHome };
  const runFixture = async (run: "first" | "continue") => {
    const report = path.join(base, `${run}.json`);
    const child = spawn(process.execPath, [CONTINUE_FIXTURE, report, run], { cwd, stdio: ["ignore", "pipe", "pipe"], env });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (output += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (output += d));
    t.after(() => child.kill("SIGKILL"));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.ok(fs.existsSync(report), `no report from the ${run} run (exit ${code}); output:\n${output}`);
    const seen = JSON.parse(fs.readFileSync(report, "utf8"));
    assert.equal(seen.failed, undefined, `${run}: ${seen.failed}\nscreen:\n${seen.screen}`);
    assert.equal(seen.runFailed, undefined, run);
    assert.deepEqual(seen.network, [], `${run}: no connection left the machine`);
    return seen;
  };

  const first = await runFixture("first");
  assert.equal(first.allowedForSession, true, "the same command ran again unasked in the first run");
  const group = path.join(usherHome, "pi-agent", "coding-sessions", workingDirectoryKey(cwd));
  const sessions = fs.readdirSync(group);
  assert.equal(sessions.length, 2, `the first session and the one /new started: ${sessions.join(", ")}`);

  // A browser session and another directory's coding session, which /resume must not list.
  const firstQuestion = sessions.map((name) => path.join(group, name)).find((file) => fs.readFileSync(file, "utf8").includes("first question"))!;
  const copyAs = (dir: string, question: string, headerCwd?: string) => {
    const id = "01900000-0000-7000-8000-00000000000" + (question.startsWith("browser") ? "1" : "2");
    let text = fs.readFileSync(firstQuestion, "utf8").replace(/"id":"[0-9a-f-]{36}"/, `"id":"${id}"`).replaceAll("first question", question);
    if (headerCwd) {
      const [header, ...rest] = text.split("\n");
      text = [JSON.stringify({ ...JSON.parse(header!), cwd: headerCwd }), ...rest].join("\n");
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), text);
    fs.utimesSync(path.join(dir, `${id}.jsonl`), new Date("2026-01-01"), new Date("2026-01-01"));
  };
  copyAs(path.join(usherHome, "pi-agent", "sessions"), "browser question");
  // Made in `elsewhere`, which holds a file; /import of it runs it here (terminal-continue-fixture.ts).
  const elsewhere = path.join(base, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, "secret.txt"), "elsewhere\n");
  fs.writeFileSync(path.join(cwd, "notes.txt"), "here\n");
  copyAs(path.join(usherHome, "pi-agent", "coding-sessions", workingDirectoryKey(elsewhere)), "other directory question", elsewhere);

  const next = await runFixture("continue");
  assert.deepEqual(next.shown, { newest: true, older: false, mode: true }, "the latest session (the one /new started) is shown, in ask mode");
  assert.equal(next.askedAgain, true, "the command allowed for the earlier run's session asks again");
  assert.deepEqual(next.answeredBy, ["faux-2", "faux-2"], "the model picked by /model answers the next turn");
  assert.equal(
    next.copilot,
    "Failed to save API key for GitHub Copilot: Usher does not sign in to github-copilot: GitHub Copilot requests present Visual Studio Code's identity, which Usher does not do.",
    "GitHub Copilot's API key entry ends at once in Usher's refusal",
  );
  assert.deepEqual(next.accountProviders, ["OpenAI"], "the account sign-ins offered are Usher's only");
  assert.deepEqual(next.flowsStarted, [], "no account sign-in flow ran");
  assert.deepEqual(next.resume, ["first question", "allowance turn"], "/resume lists this directory's coding sessions only");
  assert.equal(
    next.importBrowser,
    "Usher does not import a browser session into the coding profile: each profile opens only its own sessions.",
    "/import of a browser session is refused",
  );
  assert.ok(
    fs.readdirSync(group).every((name) => !fs.readFileSync(path.join(group, name), "utf8").includes("browser question")),
    "no copy of the browser session in this directory's folder",
  );
  assert.deepEqual(next.importOther, ["secret.txt"], "the session imported from elsewhere runs here: a read there asks, a read here does not");
});
