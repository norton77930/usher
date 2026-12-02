// Preloaded into a bin subprocess (`node --import <this file> dist/bin.js`): Pi's auth file
// (auth.json in PI_CODING_AGENT_DIR) cannot be stat'ed, opened or read, each failing with EACCES as
// for a file the user is denied, for Usher and for Pi's own imports of fs. USHER_TEST_DENIED
// (comma-separated: stat, open, read) limits which of them fail; unset, all do. With
// USHER_TEST_DENIED_WHILE (a path), they fail only while that path exists, so a test can deny the
// file once a session has started. The bin itself is unchanged.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const authFile = path.resolve(process.env.PI_CODING_AGENT_DIR ?? "", "auth.json").toLowerCase();
const denied = new Set((process.env.USHER_TEST_DENIED ?? "stat,open,read").split(","));
const deniedWhile = process.env.USHER_TEST_DENIED_WHILE;
const existsSync = fs.existsSync;
for (const [name, method, syscall] of [
  ["stat", "statSync", "stat"],
  ["open", "openSync", "open"],
  ["read", "readFileSync", "open"],
] as const) {
  if (!denied.has(name)) continue;
  const original = fs[method] as (...args: unknown[]) => unknown;
  (fs as unknown as Record<string, unknown>)[method] = (target: unknown, ...rest: unknown[]) => {
    if (typeof target !== "string" || path.resolve(target).toLowerCase() !== authFile) return original.call(fs, target, ...rest);
    if (deniedWhile !== undefined && !existsSync(deniedWhile)) return original.call(fs, target, ...rest);
    throw Object.assign(new Error(`EACCES: permission denied, ${syscall} '${target}'`), { code: "EACCES", errno: -13, syscall, path: target });
  };
}
syncBuiltinESMExports();
