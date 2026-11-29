#!/usr/bin/env node
// The bin entry of the bundle (scripts/bundle.mjs); not part of the unbundled output.
//
// Pi reads its name and version from the package.json in its package directory when its config
// module loads. In the bundle that directory would be Usher's, so Pi would report Usher's name and
// version, also to providers. The bundle ships a copy of Pi's package.json in pi/ beside this file,
// and PI_PACKAGE_DIR (Pi's own variable) names it. It always names the copy: the bundle holds this
// one Pi, so a value inherited from the environment names some other Pi install.
//
// Set before bin.ts is imported, dynamically: a static import is evaluated before this module's
// body, and with it whatever chunk holds Pi's config. This file imports only node:url statically.
import { fileURLToPath } from "node:url";

process.env.PI_PACKAGE_DIR = fileURLToPath(new URL("./pi", import.meta.url));
await import("./bin.ts");
