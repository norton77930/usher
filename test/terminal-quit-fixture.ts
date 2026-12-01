// Run by terminal.test.ts as its own process, in a temporary working directory and home: the
// terminal interface (terminal.ts runTerminal) on a scripted terminal with a scripted model, left
// with Ctrl+D after one turn, as a user leaves it. What Pi and Usher print on leaving goes to this
// process's stdout, which the test reads; the fixture writes nothing else there. Pi prints its
// line only to a terminal, so stdout reports itself as one just before leaving. argv[2]:
// - "latest": the session left is the latest of the working directory;
// - "older": another session of the directory was written to after it, so it is not.
// A failure is written to stderr and exits 1.
import fs from "node:fs";
import path from "node:path";
import { newSessionDir } from "../src/session-store.ts";
import { codingProfile } from "../src/profile.ts";
import { ScriptedTerminal, sleep } from "./scripted-terminal.ts";

const run = process.argv[2] as "latest" | "older";

const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
const { runTerminal } = await import("../src/terminal.ts");

const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", name: "Faux One" }] });
faux.setResponses([fauxAssistantMessage("TURN DONE")]);
const create = ModelRuntime.create.bind(ModelRuntime);
ModelRuntime.create = async (...args: Parameters<typeof create>) => {
  const runtime = await create(...args);
  runtime.registerNativeProvider(faux.provider);
  for (let pass = 0; pass < 10 && !runtime.hasConfiguredAuth("faux"); pass++) await runtime.getAvailable();
  return runtime;
};

const fail = (error: unknown) => {
  process.stderr.write(`FIXTURE FAILED: ${String((error as Error)?.stack ?? error)}\nscreen:\n${terminal.text().slice(-3000)}\n`);
  process.exit(1);
};
const terminal = new ScriptedTerminal();
void runTerminal({ cwd: process.cwd(), terminal }).catch(fail);
try {
  await terminal.waitFor("mode: ask");
  await terminal.waitFor("faux-1");
  await sleep(300);
  const since = terminal.mark();
  await terminal.submit("one question");
  await terminal.waitFor("TURN DONE", since);
  await sleep(500);
  if (run === "older") {
    // A session of this directory written to after the one being left (as another `usher code` would).
    const group = newSessionDir(path.join(process.env.USHER_HOME!, "pi-agent"), codingProfile.sessionStore, process.cwd());
    const newer = path.join(group, "2099-01-01T00-00-00-000Z_01900000-0000-7000-8000-000000000009.jsonl");
    fs.writeFileSync(newer, "");
    fs.utimesSync(newer, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  }
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  await terminal.keys("\x04"); // Ctrl+D on an empty input line: Pi ends the process.
  await sleep(30_000);
  fail(new Error("the process did not end after Ctrl+D"));
} catch (error) {
  fail(error);
}
