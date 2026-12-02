// The bin's commands other than serving ACP: `usher status --json`, `usher login <provider>` and
// `usher code` (the terminal interface, terminal.ts, loaded only by that command). A credential is read from a hidden prompt (a terminal) or from stdin (a pipe), never from the
// command line (visible in process lists), and is never echoed or printed. It is stored by Pi in
// the auth file Usher reads (sign-ins.ts). Messages go to stderr; stdout carries only status's JSON.
import fs from "node:fs";
import readline from "node:readline";
import type { AuthEvent, AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import {
  AuthFileError,
  CHATGPT_SIGN_IN,
  isAuthFileError,
  openUsherModels,
  providerRefusal,
  REPLACE_OPTION,
  replaceCommand,
  signInRefusal,
  type StoredCommandKey,
  storedCommandKeys,
  USHER_SIGN_IN_IDENTITY,
} from "./sign-ins.ts";
import { usherStatus } from "./status.ts";
import { visible } from "./visible-text.ts";

export const USAGE = `Usage:
  usher                          serve the Agent Client Protocol on stdio
  usher code                     open the terminal interface with the coding profile in this directory
  usher code --continue          the same, in the latest coding session of this directory
  usher status --json           print which providers Usher can use, as one JSON object
  usher login <provider>      store an API key for <provider>, read from a hidden prompt or stdin
  usher login ${CHATGPT_SIGN_IN.name}     sign in with ChatGPT (OpenAI)
  usher login <provider> --replace   also replace a sign-in of <provider> that Usher does not use
`;

/** Run the command in `args` (the bin's arguments); resolves with the exit code. */
export async function runCommand(args: readonly string[]): Promise<number> {
  if (args[0] === "code") return code(args.slice(1));
  if (args[0] === "status" && args.length === 2 && args[1] === "--json") return status();
  if (args[0] === "login" && args.length === 2 && args[1] !== REPLACE_OPTION) return login(args[1], false);
  if (args[0] === "login" && args.length === 3 && args[2] === REPLACE_OPTION && args[1] !== REPLACE_OPTION) return login(args[1], true);
  // Never echo the arguments: a key typed on the command line would be printed again.
  process.stderr.write(USAGE);
  return 2;
}

function say(text: string): void {
  process.stderr.write(`${text}\n`);
}

const CONTINUE = "--continue";

/**
 * `usher code [--continue]`: the terminal interface in the current directory, in a new session or,
 * with --continue, in the latest coding session of that directory. It takes no other argument
 * (none is echoed: it may be a key typed in the wrong place), and needs a terminal on both stdin
 * and stdout, and a working directory whose entries can be listed; each is checked before the
 * interface's code is loaded. The directory is checked first, so it is named whether or not a
 * terminal is attached.
 */
async function code(rest: readonly string[]): Promise<number> {
  const continueLatest = rest.length === 1 && rest[0] === CONTINUE;
  if (rest.length > 0 && !continueLatest) {
    say(`usher: usher code takes no argument other than ${CONTINUE}.`);
    return 2;
  }
  let cwd: string;
  try {
    cwd = process.cwd();
  } catch {
    // The directory was deleted under the process (POSIX; Windows cannot delete a directory in use).
    say("usher: the current directory no longer exists. Change to a directory that does, then run usher code again.");
    return 1;
  }
  try {
    fs.opendirSync(cwd).closeSync();
  } catch {
    say(`usher: the directory ${visible(cwd)} cannot be read.`);
    return 1;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    say("usher: usher code needs a terminal: run it in a terminal, not with its input or output piped or redirected.");
    return 1;
  }
  const { runTerminal, StoredSessionError } = await import("./terminal.ts");
  try {
    await runTerminal({ cwd, continueLatest });
  } catch (error) {
    // The one failure with a message of its own; its text names no part of the file.
    if (!(error instanceof StoredSessionError)) throw error;
    say(`usher: ${error.message}`);
    return 1;
  }
  return 0;
}

async function status(): Promise<number> {
  let answer: string;
  let commandKeys: StoredCommandKey[];
  try {
    // One read-only opening of the auth file serves both.
    const models = await openUsherModels({ readOnly: true });
    answer = JSON.stringify(await usherStatus(models));
    // Such a key is not usable; why is said on stderr, so the JSON keeps its shape.
    commandKeys = await storedCommandKeys(models);
  } catch (error) {
    // One fixed line, never the error's text: Pi's messages can quote the auth file.
    say(`usher: ${isAuthFileError(error) ? new AuthFileError().message : "the status could not be determined"}; no status was printed.`);
    return 1;
  }
  // Written directly: the bin sends console output to stderr.
  process.stdout.write(`${answer}\n`);
  // The advice only where `usher login` would accept the provider; a custom Pi provider gets the reason alone.
  for (const refused of commandKeys) {
    const advice = refused.replace ? ` To replace it, run ${refused.replace}.` : "";
    say(`usher: Usher does not use the sign-in stored for ${refused.providerId}: ${refused.reason}.${advice}`);
  }
  return 0;
}

async function login(name: string, replace: boolean): Promise<number> {
  const chatgpt = name === CHATGPT_SIGN_IN.name;
  const providerId = chatgpt ? CHATGPT_SIGN_IN.providerId : name;
  const { runtime, credentials } = await openUsherModels({ refreshOnCreate: false });
  const provider = runtime.getProvider(providerId);
  if (!provider) {
    // The name is not repeated: it may be a key typed in the wrong place.
    say(`usher: no provider has that name. Providers: ${runtime.getProviders().map((p) => p.id).join(", ")}, or ${CHATGPT_SIGN_IN.name}.`);
    return 1;
  }
  const refused = providerRefusal(providerId);
  if (refused) {
    say(`usher: Usher does not sign in to ${providerId}: ${refused}.`);
    return 1;
  }
  if (!chatgpt && !provider.auth.apiKey?.login) {
    say(`usher: ${providerId} has no API key sign-in, and Usher does not use ${signInRefusal(providerId, "oauth")}.`);
    return 1;
  }
  // Pi keeps one sign-in per provider in an auth file other tools (the Pi CLI) share: one Usher
  // does not use belongs to them and is replaced only when asked.
  const held = await credentials.storedRefusal(providerId);
  if (held && !replace) {
    // The checks above leave only sign-ins `usher login` accepts, so the command is always there.
    const command = replaceCommand(runtime, providerId, name);
    say(
      `usher: Pi's auth file holds ${held} for ${providerId}. That sign-in belongs to another tool, and Usher will not replace it. ` +
        `${command ? `Run ${command} to replace it, or set` : "Set"} ${providerId}'s API key environment variable instead.`,
    );
    return 1;
  }
  if (held) credentials.allowReplacing(providerId);
  const prompts = new Prompts();
  try {
    if (chatgpt) {
      await runtime.login(providerId, "oauth", prompts.interaction(), USHER_SIGN_IN_IDENTITY);
    } else {
      await runtime.login(providerId, "api_key", prompts.interaction());
    }
    await runtime.settleCredentialWrites();
    say(`usher: signed in to ${providerId}.`);
    return 0;
  } catch (error) {
    say(`usher: sign-in to ${providerId} failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    prompts.close();
  }
}

/** Login prompts on the terminal (a secret is read without echo) or, from a pipe, one line each. */
class Prompts {
  private lines?: readline.Interface;
  private queued: string[] = [];
  private waiting?: { resolve: (line: string) => void; reject: (error: Error) => void };
  private ended = false;

  interaction(): AuthInteraction {
    return { prompt: (prompt) => this.prompt(prompt), notify: (event) => this.notify(event) };
  }

  close(): void {
    this.lines?.close();
    process.stdin.pause();
  }

  private notify(event: AuthEvent): void {
    if (event.type === "auth_url") {
      say(`Open this address in your browser to sign in:\n${event.url}`);
      if (event.instructions) say(event.instructions);
    } else if (event.type === "device_code") {
      say(`Go to ${event.verificationUri} and enter the code ${event.userCode}.`);
    } else {
      say(event.message);
      for (const link of event.type === "info" ? (event.links ?? []) : []) say(`${link.label ?? link.url}: ${link.url}`);
    }
  }

  private async prompt(prompt: AuthPrompt): Promise<string> {
    if (prompt.type === "select") {
      say(prompt.message);
      prompt.options.forEach((option, index) => say(`  ${index + 1}. ${option.label}`));
    }
    const label = prompt.type === "select" ? "Choose a number" : prompt.message;
    const answer = (prompt.type === "secret" && process.stdin.isTTY ? await this.hidden(label, prompt.signal) : await this.line(label, prompt.signal)).trim();
    if (prompt.type === "select") {
      const chosen = prompt.options[Number(answer) - 1] ?? prompt.options.find((option) => option.id === answer);
      if (!chosen) throw new Error("No such choice.");
      return chosen.id;
    }
    if (answer.length === 0) throw new Error("Nothing was entered.");
    return answer;
  }

  /** One line of input: typed on the terminal (shown), or the next line of a pipe. */
  private line(label: string, signal: AbortSignal | undefined): Promise<string> {
    if (process.stdin.isTTY) process.stderr.write(`${label} `);
    if (!this.lines) {
      this.lines = readline.createInterface({ input: process.stdin, terminal: false });
      this.lines.on("line", (line) => (this.waiting ? this.take().resolve(line) : this.queued.push(line)));
      this.lines.on("close", () => {
        this.ended = true;
        if (this.waiting) this.take().reject(new Error("The input ended before an answer was given."));
      });
    }
    const queued = this.queued.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.ended) return Promise.reject(new Error("The input ended before an answer was given."));
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.waiting = undefined;
        reject(new Error("The prompt was answered another way."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting = {
        resolve: (line) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(line);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
    });
  }

  private take() {
    const waiting = this.waiting!;
    this.waiting = undefined;
    return waiting;
  }

  /** A secret typed on the terminal: nothing is echoed. Backspace deletes, Ctrl-C cancels. */
  private hidden(label: string, signal: AbortSignal | undefined): Promise<string> {
    process.stderr.write(`${label} (not shown): `);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    return new Promise((resolve, reject) => {
      let value = "";
      const finish = (error?: Error) => {
        stdin.off("data", onData);
        signal?.removeEventListener("abort", onAbort);
        stdin.setRawMode(false);
        stdin.pause();
        process.stderr.write("\n");
        if (error) reject(error);
        else resolve(value);
      };
      const onAbort = () => finish(new Error("The prompt was answered another way."));
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (ch === "\r" || ch === "\n") return finish();
          if (ch === "\u0003") return finish(new Error("Cancelled."));
          if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
          else if (ch >= " ") value += ch;
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      stdin.on("data", onData);
    });
  }
}
