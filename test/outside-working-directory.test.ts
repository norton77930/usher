// Files outside the working directory (spec #22, ticket #26): in the coding profile's ask and
// auto-edit modes, a read, search, listing, edit or write whose target is outside the session's
// working directory asks first; full auto does not ask. First the gate on its own (how a path is
// judged), then the coding profile end to end through the in-memory harness.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { mayBeSamePath, mayBeWithin, surelySamePath, surelyWithin } from "../src/path-rule.ts";
import { createPermissionGate, type AskUser } from "../src/permission-gate.ts";
import { codingProfile } from "../src/profile.ts";
import { fauxAssistantMessage, fauxToolCall, linkFolder, shortPath, startHarness, tempDir, type Harness } from "./harness.ts";

// Pi's grep and find download ripgrep and fd when they are missing: keep the suite offline.
process.env.PI_OFFLINE = "1";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** A fresh folder holding `project` (the working directory, with `notes.txt`) and `outside` (with `secret.txt`). */
function layout() {
  const root = tempDir("outside");
  dirs.push(root);
  const project = path.join(root, "project");
  const outside = path.join(root, "outside");
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, "notes.txt"), "hello\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret\n");
  return { root, project, outside };
}

/** Whether a call of `toolName` with `input` runs unasked (`run`) or asks (`ask`) in `modeId`, in `workingDirectory`. */
async function decision(toolName: string, input: Record<string, unknown>, workingDirectory: string, modeId = "ask"): Promise<"run" | "ask"> {
  const gate = createPermissionGate(codingProfile, { workingDirectory });
  let asked = false;
  const ask: AskUser = async () => {
    asked = true;
    return "allow-once";
  };
  await gate.decide({ id: "call-1", toolName, input }, { modeId, ask, cancelled: new AbortController().signal });
  return asked ? "ask" : "run";
}

/** One call of each of Pi's file tools, at `folder` or at a file in it (`file`, or `editedFile` for edit). */
function fileToolCalls(folder: string, file: string, editedFile = file): Omit<ScriptedCall, "id">[] {
  return [
    { name: "read", input: { path: file } },
    { name: "grep", input: { pattern: "secret", path: folder } },
    { name: "find", input: { pattern: "*.txt", path: folder } },
    { name: "ls", input: { path: folder } },
    { name: "edit", input: { path: editedFile, edits: [{ oldText: "secret", newText: "public" }] } },
    { name: "write", input: { path: path.join(folder, "new.txt"), content: "new\n" } },
  ];
}

test("a read outside the working directory asks in ask mode; a read inside it runs", async () => {
  const { project, outside } = layout();

  assert.equal(await decision("read", { path: path.join(outside, "secret.txt") }, project), "ask");
  assert.equal(await decision("read", { path: "notes.txt" }, project), "run");
});

test("each file tool asks for a target outside the working directory in ask and auto-edit, and runs in full auto", async () => {
  const { project, outside } = layout();
  const expected: Record<string, "run" | "ask"> = { ask: "ask", "auto-edit": "ask", "full-auto": "run" };
  for (const [modeId, want] of Object.entries(expected)) {
    for (const call of fileToolCalls(outside, path.join(outside, "secret.txt"))) {
      assert.equal(await decision(call.name, call.input, project, modeId), want, `${call.name} in ${modeId}`);
    }
  }
});

test("in auto-edit each file tool runs for a target inside the working directory", async () => {
  const { project } = layout();
  for (const call of fileToolCalls(project, path.join(project, "notes.txt"))) {
    assert.equal(await decision(call.name, call.input, project, "auto-edit"), "run", call.name);
  }
});

test("a search or listing with no path, or an empty one, works in the working directory and runs", async () => {
  const { project } = layout();
  for (const toolName of ["grep", "find", "ls"]) {
    const input: Record<string, unknown> = toolName === "ls" ? {} : { pattern: "*.txt" };
    assert.equal(await decision(toolName, input, project), "run", toolName);
    assert.equal(await decision(toolName, { ...input, path: "" }, project), "run", `${toolName} with an empty path`);
  }
});

test("grep's glob and find's pattern only filter what is found under the path, so they are not judged as locations", async () => {
  const { project, outside } = layout();

  assert.equal(await decision("find", { pattern: path.join(outside, "*.txt") }, project), "run");
  assert.equal(await decision("find", { pattern: "../outside/*.txt" }, project), "run");
  assert.equal(await decision("grep", { pattern: "secret", glob: "../outside/*.txt" }, project), "run");
});

test("relative paths resolve against the working directory and .. segments are followed", async () => {
  const { root, project } = layout();
  fs.mkdirSync(path.join(root, "project-other"));

  for (const inside of ["notes.txt", "./notes.txt", ".", "./", "sub/../notes.txt", "../project/notes.txt", path.join("..", "project")]) {
    assert.equal(await decision("read", { path: inside }, project), "run", inside);
  }
  for (const outside of ["..", "../", "../outside/secret.txt", "sub/../../outside/secret.txt", "../project-other", "../project-other/x.txt"]) {
    assert.equal(await decision("read", { path: outside }, project), "ask", outside);
  }
});

test("a link inside the working directory that points outside it is outside", async () => {
  const { project, outside } = layout();
  linkFolder(outside, path.join(project, "link"));

  assert.equal(await decision("read", { path: path.join("link", "secret.txt") }, project), "ask");
  assert.equal(await decision("ls", { path: "link" }, project), "ask");
  assert.equal(await decision("grep", { pattern: "secret", path: "link" }, project), "ask");
  assert.equal(await decision("write", { path: path.join("link", "new.txt"), content: "x" }, project, "auto-edit"), "ask");
  assert.equal(await decision("write", { path: path.join("link", "new", "deeper.txt"), content: "x" }, project, "auto-edit"), "ask");
});

test("a link to a file outside the working directory is outside", async (t) => {
  const { project, outside } = layout();
  try {
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(project, "secret-link.txt"), "file");
  } catch (error) {
    // A junction links folders only, so without the privilege for symbolic links there is no file link to test.
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("creating a symbolic link to a file needs a privilege this Windows account lacks");
      return;
    }
    throw error;
  }

  assert.equal(await decision("read", { path: "secret-link.txt" }, project), "ask");
});

test("a path that does not exist yet is judged by its nearest existing ancestor", async () => {
  const { project, outside } = layout();
  linkFolder(outside, path.join(project, "link"));

  assert.equal(await decision("write", { path: path.join("new", "deeper", "file.txt"), content: "x" }, project, "auto-edit"), "run");
  assert.equal(await decision("read", { path: "missing.txt" }, project), "run");
  assert.equal(await decision("write", { path: path.join(outside, "new", "file.txt"), content: "x" }, project, "auto-edit"), "ask");
  assert.equal(await decision("write", { path: path.join("link", "new", "file.txt"), content: "x" }, project, "auto-edit"), "ask");
});

test("a link whose target does not exist cannot be resolved, so a path through it asks", async () => {
  const { project, outside } = layout();
  linkFolder(path.join(outside, "not-yet"), path.join(project, "dangling"));

  assert.equal(await decision("write", { path: path.join("dangling", "file.txt"), content: "x" }, project, "auto-edit"), "ask");
  assert.equal(await decision("ls", { path: "dangling" }, project), "ask");
});

test("a path that cannot be resolved asks", async () => {
  const { project } = layout();

  assert.equal(await decision("read", { path: "bad\0name.txt" }, project), "ask");
  assert.equal(await decision("read", { path: 42 }, project), "ask");
  assert.equal(await decision("read", { path: "notes.txt" }, path.join(project, "missing-working-directory")), "ask");
});

test("a path through links that loop asks", async () => {
  const { project } = layout();
  linkFolder(path.join(project, "loop-b"), path.join(project, "loop-a"));
  linkFolder(path.join(project, "loop-a"), path.join(project, "loop-b"));

  assert.equal(await decision("read", { path: path.join("loop-a", "file.txt") }, project), "ask");
  assert.equal(await decision("write", { path: path.join("loop-a", "file.txt"), content: "x" }, project, "auto-edit"), "ask");
});

test("a path inside the working directory whose lookup is denied (EACCES) asks, rather than being judged by its ancestor", async (t) => {
  const { project } = layout();
  const denied = path.join(project, "denied");
  fs.mkdirSync(denied);
  const lstat = fsp.lstat;
  t.mock.method(fsp, "lstat", async (target: fs.PathLike, ...rest: unknown[]) => {
    if (path.resolve(String(target)).toLowerCase().startsWith(denied.toLowerCase())) {
      throw Object.assign(new Error(`EACCES: permission denied, lstat '${target}'`), { code: "EACCES", syscall: "lstat", path: String(target) });
    }
    return (lstat as (...args: unknown[]) => Promise<fs.Stats>)(target, ...rest);
  });

  assert.equal(await decision("read", { path: path.join("denied", "file.txt") }, project), "ask");
  assert.equal(await decision("write", { path: path.join("denied", "file.txt"), content: "x" }, project, "auto-edit"), "ask");
  assert.equal(await decision("read", { path: "notes.txt" }, project), "run", "a path elsewhere in the folder still runs");
});

test("a working directory reached through a link: paths through the link and through its real path are inside", async () => {
  const { root, project, outside } = layout();
  const linkedProject = path.join(root, "linked-project");
  linkFolder(project, linkedProject);

  assert.equal(await decision("read", { path: "notes.txt" }, linkedProject), "run");
  assert.equal(await decision("read", { path: path.join(project, "notes.txt") }, linkedProject), "run");
  assert.equal(await decision("read", { path: path.join(linkedProject, "notes.txt") }, project), "run");
  assert.equal(await decision("read", { path: path.join(outside, "secret.txt") }, linkedProject), "ask");
});

test("~ is the home directory, as Pi resolves it", async () => {
  const { project } = layout();

  assert.equal(await decision("read", { path: "~" }, project), "ask");
  assert.equal(await decision("read", { path: "~/.ssh/id_rsa" }, project), "ask");
});

test("read is judged on the file Pi would read: a curly-apostrophe variant outside the working directory asks", async () => {
  const { root } = layout();
  // Pi reads `it’s project/secret.txt` for `secret.txt` in `it's project` when only the former exists.
  const project = path.join(root, "it's project");
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(root, "it\u2019s project"));
  fs.writeFileSync(path.join(root, "it\u2019s project", "secret.txt"), "secret\n");

  assert.equal(await decision("read", { path: "secret.txt" }, project), "ask");
  assert.equal(await decision("ls", { path: "." }, project), "run");
});

test("a target is resolved as Pi's file tools resolve it", async () => {
  const piPaths = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js");
  const { resolveAsPi } = await import("../src/working-directory.ts");
  const { project } = layout();
  const inputs = ["notes.txt", "./a/../b", "../x", "..", "@notes.txt", "~", "~/x", "a\u00A0b", "/c/Users/x", "/mnt/d/x", "//server/x", "file:///tmp/x", "file:///C:/x"];
  if (process.platform === "win32") inputs.push("~\\x", "C:/x", "C:x", "D:x", "\\\\?\\C:\\a\\..\\b", "\\x", "notes.txt\\", "C:\\x\\.\\y\\..");
  const outcome = (resolve: () => string) => {
    try {
      return resolve();
    } catch {
      return "throws";
    }
  };
  for (const input of inputs) {
    assert.equal(outcome(() => resolveAsPi(input, project)), outcome(() => piPaths.resolveToCwd(input, project)), input);
  }
});

const windows = { skip: process.platform !== "win32" ? "Windows paths" : false };

test("on Windows, letter case, slashes, trailing separators and the \\\\?\\ prefix do not change what is inside", windows, async () => {
  const { project, outside } = layout();
  const notes = path.join(project, "notes.txt");

  for (const inside of [notes.toUpperCase(), notes.toLowerCase(), notes.replaceAll("\\", "/"), project + "\\", project + "/", `\\\\?\\${notes}`, `//?/${notes.replaceAll("\\", "/")}`]) {
    assert.equal(await decision("read", { path: inside }, project), "run", inside);
  }
  assert.equal(await decision("read", { path: "notes.txt" }, project.toUpperCase()), "run", "working directory in upper case");
  const secret = path.join(outside, "secret.txt");
  for (const outsidePath of [secret.toUpperCase(), secret.replaceAll("\\", "/"), `\\\\?\\${secret}`]) {
    assert.equal(await decision("read", { path: outsidePath }, project), "ask", outsidePath);
  }
});

test("on Windows, a match that allows ignores the case of ASCII letters only; one that asks, at least what NTFS ignores", windows, () => {
  // KELVIN SIGN lowercases to "k" in JavaScript, but NTFS keeps it apart from "K" and "k" (#58).
  assert.equal(surelySamePath("C:\\x\\WORK", "C:\\x\\work"), true);
  assert.equal(surelyWithin("C:\\x\\work", "C:\\X\\WORK\\new.txt"), true);
  assert.equal(surelySamePath("C:\\x\\wor\u212A", "C:\\x\\work"), false);
  assert.equal(surelyWithin("C:\\x\\work", "C:\\x\\wor\u212A\\new.txt"), false);
  assert.equal(surelySamePath("C:\\x\\CAF\u00C9", "C:\\x\\caf\u00E9"), false);
  // NTFS ignores the case of \u00C9 too; folding more (KELVIN SIGN, LONG S) only adds asks.
  assert.equal(mayBeSamePath("C:\\x\\CAF\u00C9", "C:\\x\\caf\u00E9"), true);
  assert.equal(mayBeWithin("C:\\x\\caf\u00E9", "C:\\X\\CAF\u00C9\\auth.json"), true);
  assert.equal(mayBeSamePath("C:\\x\\wor\u212A", "C:\\x\\WORK"), true);
  assert.equal(mayBeSamePath("C:\\x\\\u017Fign-in", "C:\\x\\Sign-in"), true);
  assert.equal(mayBeWithin("C:\\x\\work", "C:\\x\\work-notes"), false);
});

test("on Windows, a Git Bash style /c/... path is judged as the drive path Pi turns it into", windows, async () => {
  const { project, outside } = layout();
  const bashStyle = (p: string) => `/${p[0].toLowerCase()}/${p.slice(3).replaceAll("\\", "/")}`;

  assert.equal(await decision("read", { path: bashStyle(path.join(fs.realpathSync.native(project), "notes.txt")) }, project), "run");
  assert.equal(await decision("read", { path: bashStyle(path.join(outside, "secret.txt")) }, project), "ask");
});

test("on Windows, another drive is outside, a drive-relative path included", windows, async () => {
  const { project } = layout();
  const otherDrive = project[0].toUpperCase() === "C" ? "D" : "C";

  assert.equal(await decision("read", { path: `${otherDrive}:\\` }, project), "ask");
  assert.equal(await decision("read", { path: `${otherDrive}:\\notes.txt` }, project), "ask");
  assert.equal(await decision("read", { path: `${otherDrive}:notes.txt` }, project), "ask");
  assert.equal(await decision("ls", { path: `${otherDrive}:` }, project), "ask");
});

test("on Windows, the 8.3 short and the long form of a path are the same place", windows, async (t) => {
  const { project } = layout();
  const long = fs.realpathSync.native(project);
  const short = shortPath(project);
  if (short === long) {
    t.skip("no 8.3 short name differs from the long name here (8.3 names may be off on this volume)");
    return;
  }

  assert.equal(await decision("read", { path: path.join(long, "notes.txt") }, short), "run");
  assert.equal(await decision("read", { path: path.join(short, "notes.txt") }, long), "run");
});

test("on Windows, a network or device path asks without being looked up", windows, async (t) => {
  const { project } = layout();
  // Every path the check looks up, the working directory's own included.
  const lookedUp: string[] = [];
  for (const method of ["access", "lstat", "realpath"] as const) {
    const original = fsp[method] as (...args: unknown[]) => Promise<unknown>;
    t.mock.method(fsp, method, (target: unknown, ...rest: unknown[]) => {
      lookedUp.push(String(target));
      return original(target, ...rest);
    });
  }
  const projectForms = [project, fs.realpathSync.native(project)].map((p) => p.toLowerCase());
  const inProject = (p: string) => projectForms.some((form) => path.resolve(p).toLowerCase().startsWith(form));
  const remotes = [
    "\\\\usher-test.invalid\\share\\x.txt",
    "//usher-test.invalid/share/x.txt",
    "file://usher-test.invalid/share/x.txt",
    "\\\\?\\UNC\\usher-test.invalid\\share\\x",
    "\\\\.\\pipe\\x",
    "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\x",
  ];
  for (const toolName of ["read", "ls", "grep", "find", "edit", "write"]) {
    for (const remote of remotes) {
      lookedUp.length = 0;
      assert.equal(await decision(toolName, { path: remote, pattern: "x" }, project), "ask", `${toolName} ${remote}`);
      assert.deepEqual(lookedUp.filter((p) => !inProject(p)), [], `${toolName} ${remote}: looked up`);
    }
  }
});

test("on Windows, a name other programs may read differently (trailing dot or space, a data stream) asks", windows, async () => {
  const { project, outside } = layout();
  linkFolder(outside, path.join(project, "link"));

  // `link.` is no file for Node, but fd and ripgrep may strip the dot and follow the link.
  assert.equal(await decision("find", { pattern: "*", path: "link." }, project), "ask");
  assert.equal(await decision("find", { pattern: "*", path: "link " }, project), "ask");
  assert.equal(await decision("read", { path: "notes.txt:stream" }, project), "ask");
});

// The coding profile end to end: the scripted model calls Pi's real file tools in the harness's
// working directory, and the test client answers the permission requests.

/** A folder outside the harness's working directory, holding `secret.txt`. */
function outsideFolder(): string {
  const outside = tempDir("outside");
  dirs.push(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "the outside secret\n");
  return outside;
}

type ToolResultMessage = { role: string; toolCallId?: string; content?: unknown };

/** The text of the tool result the model received for `toolCallId`, from a model request's messages. */
function toolResultText(messages: readonly unknown[], toolCallId: string): string {
  const result = (messages as ToolResultMessage[]).find((m) => m.role === "toolResult" && m.toolCallId === toolCallId);
  return JSON.stringify(result?.content ?? null);
}

type ScriptedCall = { id: string; name: string; input: Parameters<typeof fauxToolCall>[1] };

/**
 * Starts a coding session in `modeId`, with `notes.txt` in its working directory, and scripts the
 * model: one reply making `calls`, then one that records in `results` the tool result it received
 * for each call, by call id.
 */
async function codingSession(modeId: string, calls: ScriptedCall[], agentDir?: string) {
  const harness = await startHarness({ profile: codingProfile, agentDir });
  h = harness;
  fs.writeFileSync(path.join(harness.cwd, "notes.txt"), "hello\n");
  const { sessionId } = await harness.newSession();
  if (modeId !== "ask") await harness.agent.request("session/set_mode", { sessionId, modeId });
  const results: Record<string, string> = {};
  harness.faux.setResponses([
    fauxAssistantMessage(
      calls.map((call) => fauxToolCall(call.name, call.input, { id: call.id })),
      { stopReason: "toolUse" },
    ),
    (context) => {
      for (const call of calls) results[call.id] = toolResultText(context.messages, call.id);
      return fauxAssistantMessage("Done.");
    },
  ]);
  return { harness, sessionId, results };
}

for (const [modeId, asks] of [["ask", true], ["auto-edit", true], ["full-auto", false]] as const) {
  test(`in ${modeId} mode reads, searches, listings, edits and writes outside the working directory ${asks ? "ask" : "run without asking"}`, async () => {
    const outside = outsideFolder();
    // Pi runs a batch's calls concurrently: the edit gets a file of its own, so the read never sees it half written.
    fs.writeFileSync(path.join(outside, "edited.txt"), "a secret to edit\n");
    const calls = fileToolCalls(outside, path.join(outside, "secret.txt"), path.join(outside, "edited.txt")).map((call) => ({
      ...call,
      id: `call_${call.name}`,
    }));
    const { harness, sessionId, results } = await codingSession(modeId, calls);

    assert.equal((await harness.prompt(sessionId, "Look outside")).stopReason, "end_turn");

    const expectAsked = asks ? calls.map((call) => call.id).sort() : [];
    assert.deepEqual(harness.permissionRequests.map((r) => r.toolCall.toolCallId).sort(), expectAsked);
    // Allowed or unasked, every call went on to run.
    for (const call of calls) assert.ok(harness.events.includes(`tool_call_update:${call.id}:in_progress`), `${call.name} ran`);
    assert.match(results.call_read, /the outside secret/);
    assert.equal(fs.readFileSync(path.join(outside, "edited.txt"), "utf8"), "a public to edit\n");
    assert.equal(fs.readFileSync(path.join(outside, "new.txt"), "utf8"), "new\n");
  });
}

test("a read through a link inside the working directory that points outside it asks, and a rejected one reads nothing", async () => {
  const outside = outsideFolder();
  const { harness, sessionId, results } = await codingSession("ask", [
    { id: "call_link", name: "read", input: { path: path.join("link", "secret.txt") } },
    { id: "call_inside", name: "read", input: { path: "notes.txt" } },
  ]);
  linkFolder(outside, path.join(harness.cwd, "link"));
  harness.answerPermissions("reject");

  assert.equal((await harness.prompt(sessionId, "Read both")).stopReason, "end_turn");

  assert.deepEqual(harness.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_link"]);
  assert.match(results.call_link, /user refused this tool call/);
  assert.doesNotMatch(results.call_link, /the outside secret/);
  assert.match(results.call_inside, /hello/);
});

test("in auto-edit a new file in a not-yet-existing folder of the working directory is written unasked; one under a link to outside asks", async () => {
  const outside = outsideFolder();
  const { harness, sessionId } = await codingSession("auto-edit", [
    { id: "call_new", name: "write", input: { path: path.join("new", "deeper", "file.txt"), content: "inside\n" } },
    { id: "call_link", name: "write", input: { path: path.join("link", "new", "file.txt"), content: "outside\n" } },
  ]);
  linkFolder(outside, path.join(harness.cwd, "link"));
  harness.answerPermissions("reject");

  assert.equal((await harness.prompt(sessionId, "Write both")).stopReason, "end_turn");

  assert.deepEqual(harness.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_link"]);
  assert.equal(fs.readFileSync(path.join(harness.cwd, "new", "deeper", "file.txt"), "utf8"), "inside\n");
  assert.equal(fs.existsSync(path.join(outside, "new")), false);
});

/**
 * The permission requests a coding session in `cwd`, in auto-edit, asks for an edit of `notes.txt`
 * and a write of a file in a new folder, both named through `dir`, another spelling of `cwd`.
 * Both are refused if asked; the files show what ran.
 */
async function askedInAutoEditThrough(cwd: string, dir: string): Promise<string[]> {
  fs.writeFileSync(path.join(cwd, "notes.txt"), "hello\n");
  const harness = await startHarness({ profile: codingProfile, cwd });
  h = harness;
  const { sessionId } = await harness.newSession();
  await harness.agent.request("session/set_mode", { sessionId, modeId: "auto-edit" });
  harness.answerPermissions("reject", "reject");
  harness.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("edit", { path: path.join(dir, "notes.txt"), edits: [{ oldText: "hello", newText: "edited" }] }, { id: "call_edit" }),
        fauxToolCall("write", { path: path.join(dir, "new", "file.txt"), content: "new\n" }, { id: "call_write" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done."),
  ]);

  assert.equal((await harness.prompt(sessionId, "Edit and write")).stopReason, "end_turn");
  const asked = harness.permissionRequests.map((r) => r.toolCall.toolCallId).sort();
  if (asked.length === 0) {
    assert.equal(fs.readFileSync(path.join(cwd, "notes.txt"), "utf8"), "edited\n");
    assert.equal(fs.readFileSync(path.join(cwd, "new", "file.txt"), "utf8"), "new\n");
  }
  return asked;
}

/** A fresh, empty working directory, by its real path. */
function workingDirectory(): string {
  const cwd = fs.realpathSync.native(tempDir("cwd"));
  dirs.push(cwd);
  return cwd;
}

test("in auto-edit an edit and a write through a link (a junction on Windows) to the working directory ask nothing", async () => {
  const cwd = workingDirectory();
  const parent = fs.realpathSync.native(tempDir("link-parent"));
  dirs.push(parent);
  const link = path.join(parent, "to-cwd");
  linkFolder(cwd, link);

  assert.deepEqual(await askedInAutoEditThrough(cwd, link), []);
});

test("on Windows, in auto-edit an edit and a write through the 8.3 short name of the working directory ask nothing", windows, async (t) => {
  const cwd = workingDirectory();
  const short = shortPath(cwd);
  if (short === cwd) {
    t.skip("no 8.3 short name differs from the long name here (8.3 names may be off on this volume)");
    return;
  }

  assert.deepEqual(await askedInAutoEditThrough(cwd, short), []);
});

test("on Windows, in auto-edit an edit and a write through a case-only different spelling of the working directory ask nothing", windows, async () => {
  const cwd = workingDirectory();

  assert.deepEqual(await askedInAutoEditThrough(cwd, cwd.toUpperCase()), []);
});

test("on Windows, in auto-edit an edit and a write through a working directory whose non-ASCII name is in another case ask nothing", windows, async () => {
  const cwd = path.join(workingDirectory(), "Caf\u00E9");
  fs.mkdirSync(cwd);

  assert.deepEqual(await askedInAutoEditThrough(cwd, path.join(path.dirname(cwd), "CAF\u00C9")), []);
});

test("on Windows, in auto-edit a write to a new folder whose name only folds to the working directory's outside ASCII asks", windows, async (t) => {
  // KELVIN SIGN lowercases to "k" in JavaScript, but NTFS keeps "wor\u212A" apart from "work" (#58).
  const x = workingDirectory();
  const cwd = path.join(x, "work");
  fs.mkdirSync(cwd);
  const sibling = path.join(x, "wor\u212A");
  if (fs.existsSync(sibling)) {
    t.skip("this volume's upcase table joins KELVIN SIGN with k, so that folder is the working directory");
    return;
  }
  const harness = await startHarness({ profile: codingProfile, cwd });
  h = harness;
  const { sessionId } = await harness.newSession();
  await harness.agent.request("session/set_mode", { sessionId, modeId: "auto-edit" });
  harness.answerPermissions("reject");
  harness.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: path.join(sibling, "new.txt"), content: "new\n" }, { id: "call_write" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
  ]);

  assert.equal((await harness.prompt(sessionId, "Write")).stopReason, "end_turn");

  assert.deepEqual(harness.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_write"]);
  assert.equal(fs.existsSync(sibling), false);
});

test("reading Usher's sign-in file asks, and a rejected read does not show the model the key", async () => {
  const agentDir = tempDir("agent");
  dirs.push(agentDir);
  const fakeKey = "fake-vault-key-for-the-sign-in-file-test-3f9a";
  const signInFile = path.join(agentDir, "auth.json");
  fs.writeFileSync(signInFile, JSON.stringify({ vault: { type: "api_key", key: fakeKey } }));
  const { harness, sessionId, results } = await codingSession("auto-edit", [{ id: "call_auth", name: "read", input: { path: signInFile } }], agentDir);
  harness.answerPermissions("reject");

  assert.equal((await harness.prompt(sessionId, "Read the sign-in file")).stopReason, "end_turn");

  assert.deepEqual(harness.permissionRequests.map((r) => r.toolCall.toolCallId), ["call_auth"]);
  assert.match(results.call_auth, /user refused this tool call/);
  assert.ok(!results.call_auth.includes(fakeKey));
});

// Usher's home is always outside: a working directory that contains it (the user's home, say)
// still asks before a file tool reaches into it.

/** A working directory holding `notes.txt` and Usher's home (`usher`, with `pi-agent/auth.json`). */
function homeInsideWorkingDirectory() {
  const root = tempDir("home-inside");
  dirs.push(root);
  const home = path.join(root, "usher");
  fs.mkdirSync(path.join(home, "pi-agent"), { recursive: true });
  fs.writeFileSync(path.join(home, "pi-agent", "auth.json"), "{}");
  fs.writeFileSync(path.join(root, "notes.txt"), "hello\n");
  return { root, home, signInFile: path.join(home, "pi-agent", "auth.json") };
}

/** As `decision`, with `alwaysOutside` handed to the gate. */
async function decisionGuarding(toolName: string, input: Record<string, unknown>, workingDirectory: string, alwaysOutside: string[], modeId = "ask") {
  const gate = createPermissionGate(codingProfile, { workingDirectory, alwaysOutside });
  let asked = false;
  const ask: AskUser = async () => {
    asked = true;
    return "allow-once";
  };
  await gate.decide({ id: "call-1", toolName, input }, { modeId, ask, cancelled: new AbortController().signal });
  return asked ? "ask" : "run";
}

test("a file tool target inside Usher's home asks in ask and auto-edit even when the working directory contains it, and runs in full auto", async () => {
  const { root, home, signInFile } = homeInsideWorkingDirectory();
  const calls: [string, Record<string, unknown>][] = [
    ["read", { path: signInFile }],
    ["read", { path: path.join("usher", "pi-agent", "auth.json") }],
    ["grep", { pattern: "key", path: home }],
    ["find", { pattern: "*.json", path: path.join(home, "pi-agent") }],
    ["ls", { path: "usher" }],
    ["edit", { path: signInFile, edits: [{ oldText: "{}", newText: "[]" }] }],
    ["write", { path: path.join(home, "not-yet", "new.txt"), content: "x" }],
  ];
  for (const modeId of ["ask", "auto-edit"]) {
    for (const [toolName, input] of calls) {
      assert.equal(await decisionGuarding(toolName, input, root, [home], modeId), "ask", `${modeId} ${toolName} ${JSON.stringify(input)}`);
    }
    assert.equal(await decisionGuarding("read", { path: "notes.txt" }, root, [home], modeId), "run", `${modeId} notes.txt`);
    assert.equal(await decisionGuarding("read", { path: path.join(root, "notes.txt") }, root, [home], modeId), "run", `${modeId} notes.txt in full`);
  }
  for (const [toolName, input] of calls) {
    assert.equal(await decisionGuarding(toolName, input, root, [home], "full-auto"), "run", `full-auto ${toolName}`);
  }
});

test("Usher's home is compared after links are resolved, without letter case on Windows, and before it exists", async () => {
  const { root, home, signInFile } = homeInsideWorkingDirectory();
  // A link inside the working directory to Usher's home.
  linkFolder(home, path.join(root, "to-home"));
  assert.equal(await decisionGuarding("read", { path: path.join("to-home", "pi-agent", "auth.json") }, root, [home]), "ask");
  // Usher's home named through a link.
  assert.equal(await decisionGuarding("read", { path: signInFile }, root, [path.join(root, "to-home")]), "ask");
  if (process.platform === "win32") {
    assert.equal(await decisionGuarding("read", { path: signInFile }, root, [home.toUpperCase()]), "ask");
  }
  // A home that does not exist yet: what would be written into it is inside it.
  assert.equal(await decisionGuarding("write", { path: path.join(root, "later", "auth.json"), content: "{}" }, root, [path.join(root, "later")], "auto-edit"), "ask");
  if (process.platform === "win32") {
    // Nor has it an on-disk case: NTFS ignores the case of \u00C9 as well (#58).
    assert.equal(await decisionGuarding("write", { path: path.join(root, "CAF\u00C9", "auth.json"), content: "{}" }, root, [path.join(root, "caf\u00E9")], "auto-edit"), "ask");
  }
  // A folder whose name only begins like Usher's home's is not in it.
  fs.mkdirSync(path.join(root, "usher-notes"));
  fs.writeFileSync(path.join(root, "usher-notes", "a.txt"), "a\n");
  assert.equal(await decisionGuarding("read", { path: path.join("usher-notes", "a.txt") }, root, [home]), "run");
});

test("in ask and auto-edit, reading the sign-in file in Usher's home inside the working directory asks; a file elsewhere in it still runs", async () => {
  const { root, home, signInFile } = homeInsideWorkingDirectory();
  const deviceId = path.join(home, "device-id");
  fs.writeFileSync(deviceId, "device\n");
  const piAgentDir = path.join(root, "pi-home");
  fs.mkdirSync(piAgentDir);
  const piSignInFile = path.join(piAgentDir, "auth.json");
  fs.writeFileSync(piSignInFile, "{}");
  const saved = { home: process.env.USHER_HOME, pi: process.env.PI_CODING_AGENT_DIR };
  process.env.USHER_HOME = home;
  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  try {
    for (const modeId of ["ask", "auto-edit"]) {
      const harness = await startHarness({ profile: codingProfile, agentDir: path.join(home, "pi-agent"), cwd: root });
      h = harness;
      const { sessionId } = await harness.newSession();
      if (modeId !== "ask") await harness.agent.request("session/set_mode", { sessionId, modeId });
      harness.answerPermissions("reject", "reject", "reject");
      harness.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("read", { path: signInFile }, { id: "call_auth" }),
            fauxToolCall("read", { path: deviceId }, { id: "call_home" }),
            fauxToolCall("read", { path: piSignInFile }, { id: "call_pi" }),
            fauxToolCall("read", { path: "notes.txt" }, { id: "call_notes" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Done."),
      ]);

      assert.equal((await harness.prompt(sessionId, "Read them")).stopReason, "end_turn");

      assert.deepEqual(harness.permissionRequests.map((r) => r.toolCall.toolCallId).sort(), ["call_auth", "call_home", "call_pi"], modeId);
      assert.ok(harness.events.includes("tool_call_update:call_notes:in_progress"), `${modeId}: notes.txt ran`);
      await harness.close();
      h = undefined;
    }
  } finally {
    for (const [name, value] of [["USHER_HOME", saved.home], ["PI_CODING_AGENT_DIR", saved.pi]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a grep or find whose search root contains Usher's home asks in ask and auto-edit, and runs in full auto; ls and read reveal nothing beneath it and run", async () => {
  const { root, home } = homeInsideWorkingDirectory();
  fs.mkdirSync(path.join(root, "src"));
  // Pi's grep and find search hidden files too, so a search of the working directory would read the sign-in file.
  const searches: [string, Record<string, unknown>][] = [
    ["grep", { pattern: "key" }],
    ["grep", { pattern: "key", path: "" }],
    ["grep", { pattern: "key", path: "." }],
    ["grep", { pattern: "key", path: root }],
    ["find", { pattern: "*.json" }],
    ["find", { pattern: "*.json", path: root }],
  ];
  for (const modeId of ["ask", "auto-edit"]) {
    for (const [toolName, input] of searches) {
      assert.equal(await decisionGuarding(toolName, input, root, [home], modeId), "ask", `${modeId} ${toolName} ${JSON.stringify(input)}`);
    }
  }
  for (const [toolName, input] of searches) {
    assert.equal(await decisionGuarding(toolName, input, root, [home], "full-auto"), "run", `full-auto ${toolName} ${JSON.stringify(input)}`);
  }
  // A search root beside Usher's home, or with no Usher folder in it, runs as before.
  assert.equal(await decisionGuarding("grep", { pattern: "key", path: "src" }, root, [home]), "run");
  assert.equal(await decisionGuarding("grep", { pattern: "key" }, path.join(root, "src"), [home]), "run");
  // ls shows one level (the home's name only) and read of a folder reads nothing.
  assert.equal(await decisionGuarding("ls", {}, root, [home]), "run");
  assert.equal(await decisionGuarding("read", { path: "." }, root, [home]), "run");
  // Compared without letter case on Windows, and a home that does not exist yet is judged where it would be.
  if (process.platform === "win32") {
    assert.equal(await decisionGuarding("grep", { pattern: "key" }, root, [home.toUpperCase()]), "ask");
    // Neither exists yet, so neither has an on-disk case; NTFS ignores the case of \u00C9 as well (#58).
    assert.equal(await decisionGuarding("find", { pattern: "*", path: "caf\u00E9" }, root, [path.join(root, "CAF\u00C9", "usher")]), "ask");
  }
  assert.equal(await decisionGuarding("find", { pattern: "*" }, root, [path.join(root, "later", "usher")]), "ask");
  assert.equal(await decisionGuarding("find", { pattern: "*", path: "src" }, root, [path.join(root, "later", "usher")]), "run");
});
