// Each profile keeps its sessions in a store of its own: browser sessions where 0.3.0 kept them
// (`<agentDir>/sessions/<id>.jsonl`), coding sessions grouped by working directory. A profile
// opens only sessions of its own store.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import { browserProfile, codingProfile, type Profile } from "../src/profile.ts";
import { latestCodingSession, latestStoredCodingSession, newSessionDir } from "../src/session-store.ts";
import { fauxAssistantMessage, startHarness, tempDir, type Harness } from "./harness.ts";

// Pi's grep and find download ripgrep and fd when they are missing: keep the suite offline.
process.env.PI_OFFLINE = "1";

const open: Harness[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function dir(prefix: string): string {
  const created = tempDir(prefix);
  dirs.push(created);
  return created;
}

async function usher(profile: Profile, shared: { agentDir: string; cwd: string }): Promise<Harness> {
  const h = await startHarness({ profile, ...shared });
  open.push(h);
  return h;
}

/** The replayed transcript: `user:` / `agent:` text per chunk. */
function transcript(updates: acp.SessionUpdate[]): string[] {
  return updates.flatMap((u) => {
    if (u.sessionUpdate === "user_message_chunk" && u.content.type === "text") return [`user:${u.content.text}`];
    if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") return [`agent:${u.content.text}`];
    return [];
  });
}

/** The error a `session/load` of `sessionId` fails with (it must fail). */
async function loadError(h: Harness, sessionId: string): Promise<{ code: number; message: string }> {
  try {
    await h.loadSession(sessionId);
  } catch (error) {
    const { code, message } = error as { code: number; message: string };
    return { code, message };
  }
  assert.fail(`session/load of ${sessionId} succeeded`);
}

/** Every session file under `root`, as paths relative to it with `/` separators. */
function filesUnder(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((name) => fs.statSync(path.join(root, name)).isFile())
    .map((name) => name.split(path.sep).join("/"));
}

/** Create a coding session in `cwd` and prompt it once; its id. */
async function codingSession(agentDir: string, cwd: string, text: string): Promise<string> {
  const h = await usher(codingProfile, { agentDir, cwd });
  const { sessionId } = await h.newSession();
  h.faux.setResponses([fauxAssistantMessage(`Answer to ${text}`)]);
  await h.prompt(sessionId, text);
  await h.close();
  open.splice(open.indexOf(h), 1);
  return sessionId;
}

/** Set the last-modified time of a coding session file. */
function touchCodingSession(agentDir: string, sessionId: string, when: Date): void {
  const root = path.join(agentDir, "coding-sessions");
  const file = filesUnder(root).find((name) => name.endsWith(`/${sessionId}.jsonl`));
  assert.ok(file, `no file for coding session ${sessionId}`);
  fs.utimesSync(path.join(root, file), when, when);
}

test("a coding session is written under coding-sessions, grouped by working directory, and loads again with its replay", async () => {
  const shared = { agentDir: dir("usher-home"), cwd: dir("project") };
  const first = await usher(codingProfile, shared);
  const { sessionId } = await first.newSession();
  first.faux.setResponses([fauxAssistantMessage("Coding answer.")]);
  await first.prompt(sessionId, "Code question");
  await first.close();

  const stored = filesUnder(path.join(shared.agentDir, "coding-sessions"));
  assert.equal(stored.length, 1);
  assert.match(stored[0], new RegExp(`^[^/]+/${sessionId}\\.jsonl$`));
  assert.deepEqual(filesUnder(path.join(shared.agentDir, "sessions")), []);

  const second = await usher(codingProfile, shared);
  await second.loadSession(sessionId);
  assert.deepEqual(transcript(second.updatesFor(sessionId)), ["user:Code question", "agent:Coding answer."]);
});

test("the browser profile fails to load a coding session's id exactly as it fails an unknown id", async () => {
  const shared = { agentDir: dir("usher-home"), cwd: dir("project") };
  const codingId = await codingSession(shared.agentDir, shared.cwd, "hello");
  const unknownId = "01900000-0000-7000-8000-000000000000";

  const browser = await usher(browserProfile, shared);
  const foreign = await loadError(browser, codingId);
  const unknown = await loadError(browser, unknownId);

  assert.deepEqual(foreign, { code: unknown.code, message: unknown.message.replace(unknownId, codingId) });
  assert.equal(foreign.code, -32002);
});

test("the coding profile fails to load a browser session's id exactly as it fails an unknown id", async () => {
  const shared = { agentDir: dir("usher-home"), cwd: dir("project") };
  const browser = await usher(browserProfile, shared);
  const { sessionId: browserId } = await browser.newSession();
  browser.faux.setResponses([fauxAssistantMessage("Browser answer.")]);
  await browser.prompt(browserId, "hello");
  await browser.close();
  open.splice(0);
  const unknownId = "01900000-0000-7000-8000-000000000000";

  const coding = await usher(codingProfile, shared);
  const foreign = await loadError(coding, browserId);
  const unknown = await loadError(coding, unknownId);

  assert.deepEqual(foreign, { code: unknown.code, message: unknown.message.replace(unknownId, browserId) });
  assert.equal(foreign.code, -32002);
});

test("a browser session written by Usher 0.3.0 still loads with the browser profile, with its replay", async () => {
  const shared = { agentDir: dir("usher-home"), cwd: dir("project") };
  // Written by v0.3.0's own adapter (its test harness, a scripted model); only the header's cwd
  // was replaced with a neutral path.
  const fixture = path.join(import.meta.dirname, "fixtures", "browser-session-0.3.0.jsonl");
  const sessionId = "01a22bc8-95c7-7362-b38c-084085a18a18";
  fs.mkdirSync(path.join(shared.agentDir, "sessions"));
  fs.copyFileSync(fixture, path.join(shared.agentDir, "sessions", `${sessionId}.jsonl`));

  const browser = await usher(browserProfile, shared);
  await browser.loadSession(sessionId);

  assert.deepEqual(transcript(browser.updatesFor(sessionId)), ["user:Written by 0.3.0", "agent:Hello from Usher 0.3.0."]);
});

test("the latest coding session of a working directory is found, and another directory's sessions are not", async () => {
  const agentDir = dir("usher-home");
  const project = dir("project");
  const other = dir("other");
  const older = await codingSession(agentDir, project, "older");
  const newer = await codingSession(agentDir, project, "newer");
  const elsewhere = await codingSession(agentDir, other, "elsewhere");
  touchCodingSession(agentDir, older, new Date("2026-01-01T00:00:03Z"));
  touchCodingSession(agentDir, newer, new Date("2026-01-01T00:00:02Z"));
  touchCodingSession(agentDir, elsewhere, new Date("2026-01-01T00:00:09Z"));

  // Latest means the session last written to, not the last created.
  assert.equal(latestCodingSession(agentDir, project), older);
  touchCodingSession(agentDir, newer, new Date("2026-01-01T00:00:04Z"));
  assert.equal(latestCodingSession(agentDir, project), newer);
  assert.equal(latestCodingSession(agentDir, other), elsewhere);
  assert.equal(latestCodingSession(agentDir, dir("empty")), undefined);
  assert.equal(latestCodingSession(dir("fresh-home"), project), undefined);
});

test("a session Pi writes from inside the terminal interface (/new, /fork: a timestamped file name) is found as the latest of its directory", async () => {
  const agentDir = dir("usher-home");
  const project = dir("project");
  const other = dir("other");
  const older = await codingSession(agentDir, project, "older");
  touchCodingSession(agentDir, older, new Date("2026-01-01T00:00:01Z"));
  // Written as Pi's /new writes it: SessionManager.create in the session's own folder.
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const write = (cwd: string, text: string) => {
    const store = SessionManager.create(cwd, newSessionDir(agentDir, codingProfile.sessionStore, cwd));
    store.appendMessage({ role: "user", content: text, timestamp: Date.now() });
    store.appendMessage(fauxAssistantMessage(`Answer to ${text}`));
    return store;
  };
  const fromInside = write(project, "newest");
  write(other, "elsewhere");
  assert.match(path.basename(fromInside.getSessionFile()!), /^\d{4}-\d{2}-\d{2}T[\d-]+Z_[0-9a-f-]+\.jsonl$/, "Pi's own file name");
  // A file that is not a session file is never taken.
  fs.writeFileSync(path.join(path.dirname(fromInside.getSessionFile()!), "notes.jsonl"), "");

  assert.equal(latestCodingSession(agentDir, project), fromInside.getSessionId());
  assert.deepEqual(latestStoredCodingSession(agentDir, project), { id: fromInside.getSessionId(), file: fromInside.getSessionFile() });
  touchCodingSession(agentDir, older, new Date(Date.now() + 60_000));
  assert.equal(latestCodingSession(agentDir, project), older);
  assert.equal(latestStoredCodingSession(agentDir, dir("empty")), undefined);
});

test("a working directory is the same whatever its spelling: a link to it, or other letter case on Windows", async () => {
  const agentDir = dir("usher-home");
  const project = dir("project");
  const sessionId = await codingSession(agentDir, project, "hello");
  const link = path.join(dir("links"), "project-link");
  fs.symlinkSync(project, link, "junction");

  assert.equal(latestCodingSession(agentDir, link), sessionId);
  assert.equal(latestCodingSession(agentDir, `${project}${path.sep}`), sessionId);
  if (process.platform === "win32") assert.equal(latestCodingSession(agentDir, project.toUpperCase()), sessionId);

  // A session started through the link lands in the same group.
  const viaLink = await codingSession(agentDir, link, "via link");
  touchCodingSession(agentDir, viaLink, new Date(Date.now() + 60_000));
  assert.equal(latestCodingSession(agentDir, project), viaLink);
});
