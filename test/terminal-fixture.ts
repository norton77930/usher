// Run by terminal.test.ts as its own process, in a temporary working directory and home: the
// terminal interface (terminal.ts runTerminal) on a scripted terminal with a scripted model, driven
// through an edit rejected then allowed, a mode change by /mode, a shell command whose turn is
// cancelled, a mode change by the shortcut, and a write outside the working directory. Writes what
// it saw as JSON to the file named by argv[2], then exits. Every connection that is not local is
// recorded and refused.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { KEY, ScriptedTerminal, sleep } from "./scripted-terminal.ts";

const reportFile = process.argv[2]!;
// The Pi directory given to the process, where Usher reads Pi's auth file; the interface moves Pi
// to a directory under Usher's home.
const authDir = process.env.PI_CODING_AGENT_DIR!;
const network: string[] = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first && typeof first === "object" ? first : { port: first, host: args[1] };
  const host = String(options.host ?? "localhost");
  if (!options.path && !/^(127\.0\.0\.1|localhost|::1)$/.test(host)) {
    network.push(`${host}:${options.port}`);
    process.nextTick(() => this.destroy(new Error("refused by the test's network guard")));
    return this;
  }
  return (connect as any).apply(this, args);
} as typeof connect;

// No rg or fd anywhere: the start-up notice names both.
const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
process.env[pathKey] = path.join(process.cwd(), "..", "empty-path");

const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
const { runTerminal } = await import("../src/terminal.ts");

const notes = path.join(process.cwd(), "notes.txt");
const outside = path.join(process.cwd(), "..", "outside.txt");
fs.writeFileSync(notes, "one\n");
const edit = (id: string, from: string, to: string) =>
  fauxAssistantMessage([fauxToolCall("edit", { path: "notes.txt", edits: [{ oldText: from, newText: to }] }, { id })], { stopReason: "toolUse" });
// The Pi variables as a shell command sees them, written to a file of the working directory.
const piVariables = ["PI_OFFLINE", "PI_SKIP_VERSION_CHECK", "PI_CODING_AGENT_DIR"];
const shown = (variable: (name: string) => string) => piVariables.map((name) => `${name}=[${variable(name)}]`).join(" ");
const showPiVariables =
  process.platform === "win32"
    ? `Set-Content -Path pi-variables.txt -Value "${shown((name) => "$env:" + name)}"`
    : `echo "${shown((name) => "$" + name)}" > pi-variables.txt`;
const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", name: "Faux One" }] });
faux.setResponses([
  // Turn 1, ask: an edit rejected, the same edit allowed.
  edit("e1", "one", "two"),
  edit("e2", "one", "two"),
  fauxAssistantMessage("TURN ONE DONE"),
  // Turn 2, auto-edit: an edit that runs unasked, then a shell command whose turn is cancelled.
  edit("e3", "two", "three"),
  fauxAssistantMessage([fauxToolCall("powershell", { command: "Remove-Item notes.txt" }, { id: "p1" })], { stopReason: "toolUse" }),
  // Turn 3, full auto: a write outside the working directory, unasked, and a shell command that
  // writes the Pi variables it sees to a file.
  fauxAssistantMessage(
    [
      fauxToolCall("write", { path: "../outside.txt", content: "out\n" }, { id: "w1" }),
      fauxToolCall(process.platform === "win32" ? "powershell" : "bash", { command: showPiVariables }, { id: "s1" }),
    ],
    { stopReason: "toolUse" },
  ),
  fauxAssistantMessage("TURN THREE DONE"),
]);
const create = ModelRuntime.create.bind(ModelRuntime);
ModelRuntime.create = async (...args: Parameters<typeof create>) => {
  const runtime = await create(...args);
  runtime.registerNativeProvider(faux.provider);
  for (let pass = 0; pass < 10 && !runtime.hasConfiguredAuth("faux"); pass++) await runtime.getAvailable();
  return runtime;
};

const seen: Record<string, unknown> = {};
const terminal = new ScriptedTerminal();
void runTerminal({ cwd: process.cwd(), terminal }).catch((error: unknown) => (seen.runFailed = String((error as Error)?.stack ?? error)));
const read = () => fs.readFileSync(notes, "utf8");
try {
  await terminal.waitFor("mode: ask");
  await terminal.waitFor("faux-1");
  await sleep(300);
  seen.header = terminal.shows("Usher ") && terminal.shows("coding profile");
  seen.piDocsLine = terminal.shows("Pi can explain its own features");
  seen.notice = terminal.shows("ripgrep (rg) and fd are not installed");

  let since = terminal.mark();
  await terminal.submit("turn one");
  await terminal.waitFor("Allow edit?", since);
  await sleep(300);
  seen.firstMenu = { path: terminal.shows("notes.txt", since), cancel: terminal.shows("Cancel the turn", since), file: read() };
  since = terminal.mark();
  await terminal.keys(KEY.down, KEY.enter); // Reject
  // The interface redraws only lines that changed: the second menu's title may not be written
  // again, but its selection is (the first menu's last selection was Reject).
  await terminal.waitFor("The user refused this tool call", since);
  await terminal.waitFor("→ Allow once", since);
  await sleep(300);
  seen.secondMenu = faux.getPendingResponseCount() === 5;
  seen.afterReject = read();
  since = terminal.mark();
  await terminal.keys(KEY.enter); // Allow once
  await terminal.waitFor("TURN ONE DONE", since);
  seen.afterAllow = read();

  since = terminal.mark();
  await terminal.command("/mode auto-edit");
  await terminal.waitFor("mode: auto-edit", since);
  since = terminal.mark();
  await terminal.submit("turn two");
  await terminal.waitFor("Allow powershell?", since);
  await sleep(300);
  seen.autoEdit = {
    editAsked: terminal.shows("Allow edit?", since),
    file: read(),
    command: terminal.shows("Remove-Item notes.txt", since),
    forSession: terminal.shows("Allow this exact command for the rest of this session", since),
  };
  since = terminal.mark();
  await terminal.keys(KEY.down, KEY.down, KEY.down, KEY.enter); // Cancel the turn
  await terminal.waitFor("Operation aborted", since);
  seen.afterCancel = { file: fs.existsSync(notes) ? read() : "deleted", pendingResponses: faux.getPendingResponseCount() };

  since = terminal.mark();
  await terminal.keys(KEY.altM); // from auto-edit the shortcut goes back to ask, never to full auto
  await terminal.waitFor("mode: ask", since);
  since = terminal.mark();
  await terminal.command("/mode full-auto");
  await terminal.waitFor("mode: full-auto", since);
  since = terminal.mark();
  await terminal.submit("turn three");
  await terminal.waitFor("TURN THREE DONE", since);
  seen.piVariables = fs.existsSync("pi-variables.txt") ? fs.readFileSync("pi-variables.txt", "utf8").trim() : null;
  seen.fullAuto = { asked: terminal.shows("Allow write?", since), outside: fs.existsSync(outside) ? fs.readFileSync(outside, "utf8") : null };
} catch (error) {
  seen.failed = String((error as Error)?.stack ?? error);
  seen.screen = terminal.text().slice(-3000);
}
seen.network = network;
// The files in the Pi directory the environment named (where the auth file is read) and in Usher's.
const files = (dir: string) => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).map((f) => f.replaceAll("\\", "/")).sort() : []);
seen.piDirFiles = files(authDir);
seen.usherPiDirFiles = files(path.join(process.env.USHER_HOME!, "pi-agent"));
fs.writeFileSync(reportFile, JSON.stringify(seen, null, 2));
process.exit(0);
