// Fixture for bin.test.ts, run as its own process (`node test/bin-abandoned-fixture.ts`), not
// part of the suite. One test that times out while its bin is still starting, then goes on the
// way an abandoned test body does: it starts another bin and gives up without closing either.
// Every bin pid is appended to the file named by USHER_FIXTURE_PIDS, one per line.
import fs from "node:fs";
import { test } from "node:test";
import { HALLPASS_INITIALIZE, tempDir } from "./harness.ts";
import { startUsher } from "./bin-client.ts";

const pidFile = process.env.USHER_FIXTURE_PIDS;
if (!pidFile) throw new Error("USHER_FIXTURE_PIDS is not set");

// The timeout is far below a bin's startup time, so the test times out awaiting `initialize`.
test("a test that times out while its bin starts", { timeout: 500 }, async (t) => {
  const home = tempDir("abandoned-home");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const first = startUsher(t, home);
  fs.appendFileSync(pidFile, `${first.pid}\n`);
  await first.call("initialize", HALLPASS_INITIALIZE).catch(() => undefined);

  const second = startUsher(t, home);
  fs.appendFileSync(pidFile, `${second.pid}\n`);
  await second.call("initialize", HALLPASS_INITIALIZE);
  throw new Error("gave up before closing the bins");
});
