// The terminal interface's controls (terminal-controls.ts) through a stand-in for Pi's extension
// API: what the permission menu offers and what each answer does, the mode command and shortcut,
// and refusal when there is no interface to ask through. The interface itself is terminal.test.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PermissionChoice } from "../src/permission-gate.ts";
import { codingProfile } from "../src/profile.ts";
import { CANCEL_TURN, MODE_SHORTCUT, terminalAsker, terminalControls } from "../src/terminal-controls.ts";
import { tempDir } from "./harness.ts";

type Handler = (event: any, ctx: any) => unknown;

/** What the stand-in interface was asked and shown; `answers` are given to its menus in turn. */
function fakeInterface(answers: (string | undefined)[] = []) {
  const shown = {
    menus: [] as { title: string; options: string[] }[],
    statuses: new Map<string, string | undefined>(),
    notes: [] as { message: string; type?: string }[],
    aborted: 0,
  };
  const ui = {
    select: async (title: string, options: string[]) => {
      shown.menus.push({ title, options });
      return answers.shift();
    },
    setStatus: (key: string, text: string | undefined) => shown.statuses.set(key, text),
    notify: (message: string, type?: string) => shown.notes.push({ message, type }),
    setHeader: () => undefined,
  };
  return { ui, shown };
}

/** The coding profile's terminal controls on a stand-in extension API, started with `ctx`. */
function started(workingDirectory: string, ctx: Partial<ExtensionContext> & { abort?: () => void }, alwaysOutside: string[] = []) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  const api = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: (name: string, options: unknown) => commands.set(name, options),
    registerShortcut: (key: string, options: unknown) => shortcuts.set(key, options),
  } as unknown as ExtensionAPI;
  for (const factory of terminalControls(codingProfile, { workingDirectory, alwaysOutside })) void factory(api);
  for (const handler of handlers.get("session_start") ?? []) handler({ type: "session_start", reason: "startup" }, ctx);
  /** Runs the tool_call hooks as Pi would: the first result that blocks wins. */
  const toolCall = async (toolName: string, input: Record<string, unknown>) => {
    for (const handler of handlers.get("tool_call") ?? []) {
      const result = (await handler({ type: "tool_call", toolCallId: `call-${toolName}`, toolName, input }, ctx)) as { block?: boolean } | undefined;
      if (result?.block) return result;
    }
    return undefined;
  };
  return { toolCall, commands, shortcuts };
}

const FOR_SESSION = "Allow this exact command for the rest of this session";

function workingDirectory(t: { after: (fn: () => void) => void }): string {
  const dir = tempDir("controls-cwd");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("in ask mode an edit asks through a menu showing the tool and the path; reject blocks it, allow once lets it run", async (t) => {
  const cwd = workingDirectory(t);
  const file = path.join(cwd, "notes.txt");
  const { ui, shown } = fakeInterface(["Reject", "Allow once"]);
  const session = started(cwd, { ui: ui as any, hasUI: true, signal: new AbortController().signal, abort: () => shown.aborted++ });

  const rejected = await session.toolCall("edit", { path: file, edits: [{ oldText: "a", newText: "b" }] });
  assert.equal(rejected?.block, true);
  assert.equal(shown.menus.length, 1);
  assert.equal(shown.menus[0].title, `Allow edit?\n${file}`);
  assert.deepEqual(shown.menus[0].options, ["Allow once", "Reject", CANCEL_TURN]);

  assert.equal(await session.toolCall("edit", { path: file, edits: [{ oldText: "a", newText: "b" }] }), undefined, "allowed once");
  assert.equal(shown.aborted, 0, "neither answer ends the turn");
  // Reading inside the working directory never asks.
  assert.equal(await session.toolCall("read", { path: file }), undefined);
  assert.equal(shown.menus.length, 2);
});

test("a shell command's menu shows the whole command; Cancel the turn, or closing the menu, blocks the call and ends the turn", async (t) => {
  const cwd = workingDirectory(t);
  const { ui, shown } = fakeInterface([CANCEL_TURN, undefined]);
  const session = started(cwd, { ui: ui as any, hasUI: true, signal: new AbortController().signal, abort: () => shown.aborted++ });
  const command = "npm test && echo \u001b[2Jdone\tnow";

  assert.equal((await session.toolCall("bash", { command }))?.block, true);
  assert.equal(shown.menus[0].title, "Allow bash?\nnpm test && echo \\u001b[2Jdone\\tnow", "control characters are shown, not sent to the screen");
  assert.equal(shown.aborted, 1);
  assert.equal((await session.toolCall("powershell", { command: "Get-ChildItem" }))?.block, true, "the menu was closed");
  assert.equal(shown.aborted, 2);
});

test("a shell command offers the session allowance, which lets the same command run unasked afterwards", async (t) => {
  const cwd = workingDirectory(t);
  const { ui, shown } = fakeInterface([FOR_SESSION]);
  const session = started(cwd, { ui: ui as any, hasUI: true, signal: new AbortController().signal, abort: () => shown.aborted++ });
  assert.equal(await session.toolCall("bash", { command: "npm test" }), undefined);
  assert.deepEqual(shown.menus[0].options, ["Allow once", FOR_SESSION, "Reject", CANCEL_TURN]);
  assert.equal(await session.toolCall("bash", { command: "npm test" }), undefined);
  assert.equal(shown.menus.length, 1, "the same command did not ask again");
});

test("a folder the gate is told to judge outside asks even inside the working directory", async (t) => {
  const cwd = workingDirectory(t);
  const own = path.join(cwd, ".usher");
  const { ui, shown } = fakeInterface(["Reject"]);
  const session = started(cwd, { ui: ui as any, hasUI: true, signal: new AbortController().signal, abort: () => shown.aborted++ }, [own]);
  assert.equal((await session.toolCall("read", { path: path.join(own, "auth.json") }))?.block, true);
  assert.equal(shown.menus.length, 1);
  assert.equal(await session.toolCall("read", { path: path.join(cwd, "a.txt") }), undefined, "the rest of the working directory does not ask");
});

test("with no interface to ask through, a call that would ask is refused and nothing is asked", async (t) => {
  const cwd = workingDirectory(t);
  const { ui, shown } = fakeInterface(["Allow once"]);
  const session = started(cwd, { ui: ui as any, hasUI: false, signal: new AbortController().signal, abort: () => shown.aborted++ });
  assert.equal((await session.toolCall("write", { path: path.join(cwd, "a.txt"), content: "x" }))?.block, true);
  assert.equal(shown.menus.length, 0);
  assert.equal(await session.toolCall("read", { path: path.join(cwd, "a.txt") }), undefined, "what runs unasked still runs");
});

test("the menu offers every choice the gate's question carries, in its order, and gives back the one picked", async () => {
  const { ui, shown } = fakeInterface([FOR_SESSION]);
  const choices = ["allow-once", "allow-for-session", "reject"] as unknown as PermissionChoice[];
  const answer = await terminalAsker(ui)({ call: { id: "c1", toolName: "bash", input: { command: "npm test" } }, choices }, new AbortController().signal);
  assert.equal(answer, "allow-for-session");
  assert.deepEqual(shown.menus[0].options, ["Allow once", FOR_SESSION, "Reject", CANCEL_TURN]);

  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(await terminalAsker(ui)({ call: { id: "c2", toolName: "bash", input: { command: "ls" } }, choices }, cancelled.signal), "cancel");
  assert.equal(shown.menus.length, 1, "a cancelled turn shows no menu");
});

test("the mode starts at ask in the footer, /mode changes it with or without an argument, the shortcut moves to the next, and the next call follows it", async (t) => {
  const cwd = workingDirectory(t);
  const file = path.join(cwd, "notes.txt");
  const { ui, shown } = fakeInterface();
  const ctx = { ui: ui as any, hasUI: true, signal: new AbortController().signal, abort: () => shown.aborted++ };
  const session = started(cwd, ctx);
  const mode = () => shown.statuses.get("usher-mode");
  assert.equal(mode(), "mode: ask");

  await session.commands.get("mode").handler("auto-edit", ctx);
  assert.equal(mode(), "mode: auto-edit");
  assert.equal(await session.toolCall("write", { path: file, content: "x" }), undefined, "auto-edit writes inside without asking");
  assert.equal(shown.menus.length, 0);

  await session.commands.get("mode").handler("everything", ctx);
  assert.equal(mode(), "mode: auto-edit", "an unknown mode changes nothing");
  assert.equal(shown.notes.at(-1)?.type, "error");

  // Alt+M moves between ask and auto-edit only: it never reaches full-auto.
  session.shortcuts.get(MODE_SHORTCUT).handler(ctx);
  assert.equal(mode(), "mode: ask");
  session.shortcuts.get(MODE_SHORTCUT).handler(ctx);
  assert.equal(mode(), "mode: auto-edit");
  session.shortcuts.get(MODE_SHORTCUT).handler(ctx);
  assert.equal(mode(), "mode: ask");
  session.shortcuts.get(MODE_SHORTCUT).handler(ctx);
  session.shortcuts.get(MODE_SHORTCUT).handler(ctx);
  assert.equal(mode(), "mode: ask", "two more presses come back to ask, never through full-auto");

  // Choosing full-auto still works, by name; Alt+M then leaves it for ask.
  await session.commands.get("mode").handler("full-auto", ctx);
  assert.equal(mode(), "mode: full-auto");
  session.shortcuts.get(MODE_SHORTCUT).handler(ctx);
  assert.equal(mode(), "mode: ask");

  // Without an argument: a menu of the modes.
  const picked = fakeInterface();
  ui.select = async (title: string, options: string[]) => {
    picked.shown.menus.push({ title, options });
    return options.find((option) => option.startsWith("auto-edit"));
  };
  await session.commands.get("mode").handler("", ctx);
  assert.equal(picked.shown.menus[0].title, "Mode (now ask)");
  assert.deepEqual(
    picked.shown.menus[0].options.map((option) => option.split(":")[0]),
    ["ask (current)", "auto-edit", "full-auto"],
  );
  assert.equal(mode(), "mode: auto-edit");

  // The menu reaches full-auto too, with no further question.
  ui.select = async (_title: string, options: string[]) => options.find((option) => option.startsWith("full-auto"));
  await session.commands.get("mode").handler("", ctx);
  assert.equal(mode(), "mode: full-auto");
});

test("a path, command or tool input holding a bidi control is shown with a visible escape in the permission menu", async () => {
  const bidi = "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200e\u200f";
  const escaped = "\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069\\u200e\\u200f";
  const choices = ["allow-once", "reject"] as unknown as PermissionChoice[];
  for (const input of [{ command: `echo ${bidi}` }, { path: `/tmp/a${bidi}.txt` }, { other: `x${bidi}` }]) {
    const { ui, shown } = fakeInterface();
    await terminalAsker(ui)({ call: { id: "c", toolName: "tool", input }, choices }, new AbortController().signal);
    const title = shown.menus[0].title;
    assert.ok(title.includes(escaped), title);
    assert.doesNotMatch(title, /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/);
  }
});
