// Run twice by terminal.test.ts, each time as its own process in the same temporary working
// directory and home: the terminal interface (terminal.ts runTerminal) on a scripted terminal with
// a scripted model. argv[2] names the report file (JSON of what was seen), argv[3] the run:
// - "first": a turn, then /new and a turn whose shell command is allowed for the session (the same
//   command then runs again unasked);
// - "continue": `usher code --continue`: the earlier conversation is shown, the mode is ask and the
//   same command asks again; a model picked by /model answers the next turn; /login to GitHub
//   Copilot ends in Usher's refusal, the account sign-ins offered are Usher's only, and no account
//   sign-in flow ran (each is a stub that records); /resume lists this directory's sessions only;
//   /import of a browser session is refused.
// Every connection that is not local is recorded and refused.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { KEY, ScriptedTerminal, sleep } from "./scripted-terminal.ts";

const reportFile = process.argv[2]!;
const run = process.argv[3] as "first" | "continue";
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

const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
const { runTerminal } = await import("../src/terminal.ts");

const COMMAND = "Write-Output usher-allowance";
const shell = (id: string) => fauxAssistantMessage([fauxToolCall("powershell", { command: COMMAND }, { id })], { stopReason: "toolUse" });
const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", name: "Faux One" }, { id: "faux-2", name: "Faux Two" }] });
/** The model of each request the scripted model answered. */
const answeredBy: string[] = [];
const by = (message: (model: string) => ReturnType<typeof fauxAssistantMessage>) => (_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
  answeredBy.push(model.id);
  return message(model.id);
};
faux.setResponses(
  run === "first"
    ? [fauxAssistantMessage("OLD CONVERSATION"), shell("p1"), shell("p2"), fauxAssistantMessage("NEWEST CONVERSATION")]
    : [by(() => shell("p3")), by((model) => fauxAssistantMessage(`ANSWER FROM ${model}`))],
);

/** The account sign-in flows that were started, by provider: each is a stub that records. */
const flowsStarted: string[] = [];
const create = ModelRuntime.create.bind(ModelRuntime);
ModelRuntime.create = async (...args: Parameters<typeof create>) => {
  const runtime = await create(...args);
  for (const provider of runtime.getProviders()) {
    const oauth = provider.auth.oauth;
    if (!oauth) continue;
    const login = async (): Promise<never> => {
      flowsStarted.push(provider.id);
      throw new Error("stub sign-in flow");
    };
    runtime.registerNativeProvider({ ...provider, auth: { ...provider.auth, oauth: { ...oauth, login } } });
  }
  runtime.registerNativeProvider(faux.provider);
  for (let pass = 0; pass < 10 && !runtime.hasConfiguredAuth("faux"); pass++) await runtime.getAvailable();
  return runtime;
};

const seen: Record<string, unknown> = {};
const terminal = new ScriptedTerminal();
void runTerminal({ cwd: process.cwd(), continueLatest: run === "continue", terminal }).catch(
  (error: unknown) => (seen.runFailed = String((error as Error)?.stack ?? error)),
);
try {
  await terminal.waitFor("mode: ask");
  await terminal.waitFor("faux-1");
  await sleep(300);
  if (run === "first") {
    let since = terminal.mark();
    await terminal.submit("first question");
    await terminal.waitFor("OLD CONVERSATION", since);
    since = terminal.mark();
    await terminal.command("/new");
    await terminal.waitFor("New session started", since);
    since = terminal.mark();
    await terminal.submit("allowance turn");
    await terminal.waitFor("Allow powershell?", since);
    await sleep(300);
    since = terminal.mark();
    await terminal.keys(KEY.down, KEY.enter); // Allow this exact command for the rest of this session
    // The second, identical command runs unasked: had it asked, the turn would wait at the menu.
    await terminal.waitFor("NEWEST CONVERSATION", since, 60_000);
    seen.allowedForSession = faux.getPendingResponseCount() === 0;
  } else {
    // The latest session's conversation is shown; the one before /new is not that session's.
    await terminal.waitFor("NEWEST CONVERSATION");
    seen.shown = { newest: terminal.shows("allowance turn"), older: terminal.shows("OLD CONVERSATION"), mode: terminal.shows("mode: ask") };

    let since = terminal.mark();
    await terminal.command("/model faux-2");
    await terminal.waitFor("Model: faux-2", since);
    since = terminal.mark();
    await terminal.submit("again");
    // The command allowed for the earlier run's session asks again.
    await terminal.waitFor("Allow powershell?", since);
    await sleep(300);
    seen.askedAgain = terminal.shows(COMMAND, since);
    since = terminal.mark();
    await terminal.keys(KEY.down, KEY.down, KEY.enter); // Reject
    await terminal.waitFor("ANSWER FROM faux-2", since);
    seen.answeredBy = answeredBy;

    since = terminal.mark();
    await terminal.command("/login github-copilot");
    await terminal.waitFor("Usher does not sign in to github-copilot", since);
    await sleep(300);
    // The message as shown, its wrapped lines joined.
    seen.copilot = terminal.text().slice(since).replace(/\s+/g, " ").match(/Failed to save API key for GitHub Copilot: Usher does not sign in to github-copilot: [^.]*\./)?.[0];

    since = terminal.mark();
    await terminal.submit("/login"); // a bare command is sent by the first Enter
    await terminal.waitFor("Sign in with an account", since);
    await sleep(300);
    since = terminal.mark();
    await terminal.keys(KEY.enter); // Sign in with an account
    await terminal.waitFor("OpenAI", since);
    await sleep(500);
    const accounts = terminal.text().slice(since);
    seen.accountProviders = ["OpenAI", "Anthropic", "Radius", "xAI", "OpenRouter", "Kimi", "Meta", "Codex"].filter((name) => accounts.includes(name));
    await terminal.keys(KEY.escape);
    await sleep(300);
    await terminal.keys(KEY.escape);
    await sleep(300);

    since = terminal.mark();
    await terminal.submit("/resume");
    await terminal.waitFor("allowance turn", since);
    await sleep(1000);
    const listed = terminal.text().slice(since);
    seen.resume = ["first question", "allowance turn", "browser question", "other directory question"].filter((text) => listed.includes(text));
    await terminal.keys(KEY.escape);
    await sleep(300);

    // /import of a browser session, named through a junction to the browser store, is refused.
    const store = path.join(process.env.USHER_HOME!, "pi-agent", "sessions");
    const link = path.join(path.dirname(process.cwd()), "browser-store-link");
    fs.symlinkSync(store, link, "junction");
    since = terminal.mark();
    await terminal.submit(`/import ${path.join(link, fs.readdirSync(store)[0]!)}`);
    await terminal.waitFor("Replace current session", since);
    await sleep(300);
    await terminal.keys(KEY.enter); // Yes
    await terminal.waitFor("Import cancelled", since);
    seen.importBrowser = terminal.text().slice(since).replace(/\s+/g, " ").match(/Usher does not import [^.]*\./)?.[0];
  }
} catch (error) {
  seen.failed = String((error as Error)?.stack ?? error);
  seen.screen = terminal.text().slice(-3000);
}
seen.flowsStarted = flowsStarted;
seen.network = network;
fs.writeFileSync(reportFile, JSON.stringify(seen, null, 2));
process.exit(0);
