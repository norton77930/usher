// The third-party notices step of the build (scripts/notices.mjs), run on fixture packages in a
// temp directory: which packages it finds in esbuild's list of bundled files, what it writes for a
// package with and without a licence file, and that it fails for a package with no licence text.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error: a plain build script, without type declarations
import { packageDirsOf, thirdPartyNotices } from "../scripts/notices.mjs";
import { tempDir } from "./harness.ts";

/** A fixture tree: `node_modules/<name>/package.json` (plus `files`) per package, removed after `t`. */
function fixture(t: TestContext, packages: Record<string, { manifest: Record<string, unknown>; files?: Record<string, string> }>) {
  const root = tempDir("notices");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, { manifest, files = {} }] of Object.entries(packages)) {
    const dir = path.join(root, "node_modules", ...name.split("/"));
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, ...manifest }));
    fs.writeFileSync(path.join(dir, "dist", "index.js"), "");
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
  }
  return root;
}

test("the packages of esbuild's bundled files are their package directories, nested ones included, Usher's own sources left out", () => {
  const dirs: string[] = packageDirsOf(
    [
      "src/bin.ts",
      "node_modules/a/dist/index.js",
      "node_modules/a/dist/esm/other.js",
      "node_modules/@s/b/lib/x.js",
      "node_modules/@s/b/node_modules/c/index.js",
      "<define:process.env>",
    ],
    "/r",
  );
  assert.deepEqual(
    dirs.map((dir) => dir.replace(/\\/g, "/")),
    ["/r/node_modules/a", "/r/node_modules/@s/b", "/r/node_modules/@s/b/node_modules/c"],
  );
});

test("the notices hold each package's name, version and licence file, and the licence named in package.json with its standard text when there is no file", (t) => {
  const root = fixture(t, {
    "with-file": { manifest: { version: "1.2.3", license: "ISC" }, files: { "LICENSE.md": "ISC licence of with-file, Copyright 2020 A" } },
    // Licences of code the package vendors, in a directory, as pi-mcp ships them.
    "@s/no-file": { manifest: { version: "4.5.6", license: "MIT" }, files: { "THIRD_PARTY_NOTICES/vendored.txt": "Vendored licence text V" } },
    "apache-no-file": { manifest: { version: "7.8.9", license: "Apache-2.0" } },
  });
  const notices = thirdPartyNotices(["with-file", "@s/no-file", "apache-no-file"].map((name) => path.join(root, "node_modules", name)));
  assert.match(notices.text, /with-file 1\.2\.3/);
  assert.match(notices.text, /ISC licence of with-file, Copyright 2020 A/);
  assert.match(notices.text, /@s\/no-file 4\.5\.6/);
  assert.match(notices.text, /Permission is hereby granted, free of charge/);
  assert.match(notices.text, /Vendored licence text V/);
  assert.match(notices.text, /TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION/);
  assert.deepEqual(notices.fallbacks, ["@s/no-file 4.5.6 (MIT)", "apache-no-file 7.8.9 (Apache-2.0)"]);
});

test("the notices step fails for a package with neither a licence file nor a licence field, or with a licence it has no standard text for", (t) => {
  const root = fixture(t, {
    fine: { manifest: { version: "1.0.0", license: "MIT" } },
    bare: { manifest: { version: "2.0.0" } },
    odd: { manifest: { version: "3.0.0", license: "SEE LICENSE IN EULA.txt" } },
  });
  const dir = (name: string) => path.join(root, "node_modules", name);
  assert.throws(() => thirdPartyNotices([dir("fine"), dir("bare")]), /bare 2\.0\.0/);
  assert.throws(() => thirdPartyNotices([dir("fine"), dir("odd")]), /odd 3\.0\.0/);
});
