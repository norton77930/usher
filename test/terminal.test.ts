// The terminal interface (`usher code`'s terminal.ts) on a scripted terminal with a scripted model,
// run as its own process (terminal-fixture.ts) in temporary directories, never the user's.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { workingDirectoryKey } from "../src/session-store.ts";
import { INSTALL_CHANGED_WARNING, inWorkingDirectory, leaveAsUsher } from "../src/terminal.ts";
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

  // A file naming a directory that no longer exists runs here too.
  fs.rmSync(there, { recursive: true });
  assert.equal(inWorkingDirectory(SessionManager, SessionManager.open(file, store), here).getCwd(), path.resolve(here));
});

test("the terminal interface holds an edit at a menu, rejects and allows it, and follows mode changes by /mode and the shortcut", { timeout: 180_000 }, async (t) => {
  const base = tempDir("terminal");
  const home = path.join(base, "home");
  const cwd = path.join(base, "work");
  for (const dir of [home, cwd, path.join(base, "empty-path")]) fs.mkdirSync(dir, { recursive: true });
  const report = path.join(base, "report.json");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const child = spawn(process.execPath, [FIXTURE, report], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, "pi-agent"), USHER_HOME: path.join(home, "usher") },
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (output += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (output += d));
  t.after(() => child.kill("SIGKILL"));
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  assert.ok(fs.existsSync(report), `no report (exit ${code}); output:\n${output}`);
  const seen = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(seen.failed, undefined, `${seen.failed}\nscreen:\n${seen.screen}`);
  assert.equal(seen.runFailed, undefined);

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
  // only the auth file, and nothing is under ~/.pi.
  assert.deepEqual(seen.piDirFiles, ["auth.json"]);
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
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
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
  const mode = { shutdown: async () => {}, maybeShowInstallChangeWarning: () => false, showWarning: (message: string) => shown.push(message) };
  const host = { dispose: async () => {}, session: {} };
  leaveAsUsher(mode as never, host as never, { agentDir: "unused", cwd: "unused", detectInstallChange: () => changed });

  assert.equal(mode.maybeShowInstallChangeWarning(), false, "no change: nothing shown");
  changed = { kind: "removed" };
  assert.equal(mode.maybeShowInstallChangeWarning(), true);
  assert.equal(mode.maybeShowInstallChangeWarning(), true);
  assert.deepEqual(shown, [INSTALL_CHANGED_WARNING]);
});

const CONTINUE_FIXTURE = fileURLToPath(new URL("./terminal-continue-fixture.ts", import.meta.url));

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
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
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
