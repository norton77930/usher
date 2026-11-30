// Preloaded into a bundled bin subprocess (`node --import <this file> bundle/bin.js`): appends the
// URL of every module the process loads after it to the file named by USHER_TEST_LOADED_MODULES,
// one per line, so a test can tell which of the bundle's chunks a path of the bin loaded. Unlike
// bin-loaded-modules.ts it loads no scripted model: that would load a second Pi from the checkout.
import fs from "node:fs";
import { registerHooks } from "node:module";

const file = process.env.USHER_TEST_LOADED_MODULES;
if (!file) throw new Error("USHER_TEST_LOADED_MODULES is not set");
registerHooks({
  load(url, context, nextLoad) {
    fs.appendFileSync(file, `${url}\n`);
    return nextLoad(url, context);
  },
});
