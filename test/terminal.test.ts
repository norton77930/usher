// The terminal interface (`usher code`'s terminal.ts) on a scripted terminal with a scripted model,
// run as its own process (terminal-fixture.ts) in temporary directories, never the user's.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./harness.ts";

const FIXTURE = fileURLToPath(new URL("./terminal-fixture.ts", import.meta.url));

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
  assert.ok(seen.usherPiDirFiles.some((file: string) => /^coding-sessions\/work-[0-9a-f]+\/[0-9a-f-]+\.jsonl$/.test(file)), seen.usherPiDirFiles.join(", "));
  assert.ok(!fs.existsSync(path.join(home, ".pi")), "nothing under ~/.pi");
});
