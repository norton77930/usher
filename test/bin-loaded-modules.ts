// Preloaded into a bin subprocess (`node --import <this file> dist/bin.js`): appends the URL of
// every module the process loads after it to the file named by USHER_TEST_LOADED_MODULES, one per
// line, so a test can tell which of Usher's modules a path of the bin loaded. The bin itself is
// unchanged. Also loads the scripted model (bin-scripted-model.ts), so the process runs offline.
import fs from "node:fs";
import { registerHooks } from "node:module";
import "./bin-scripted-model.ts";

const file = process.env.USHER_TEST_LOADED_MODULES;
if (!file) throw new Error("USHER_TEST_LOADED_MODULES is not set");
registerHooks({
  load(url, context, nextLoad) {
    fs.appendFileSync(file, `${url}\n`);
    return nextLoad(url, context);
  },
});
