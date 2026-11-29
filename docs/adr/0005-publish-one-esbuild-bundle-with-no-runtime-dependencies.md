# Publish one esbuild bundle with no runtime dependencies

The installed 0.2.0 package loaded about a thousand separate files from Pi and its dependencies at every start, and on the owner's machine the cost is per file read: `usher status --json` and `initialize` plus `session/new` took several seconds each, which a client such as Hallpass pays for every conversation. From 0.3.0 the published package is one esbuild bundle of Usher, Pi, pi-mcp, the ACP SDK and all their dependencies, and it has no runtime dependencies. Pi is still the published SDK at a pinned version (ADR 0001); only how it reaches users changes.

What the bundle needs beyond the bundled code:

- Pi reads its name and version from the nearest `package.json`, which in the bundle would be Usher's. A copy of Pi's `package.json` ships in `bundle/pi/`, and the bundle's bin entry sets `PI_PACKAGE_DIR` to it before Pi loads, so Pi keeps reporting its own name and version, also to providers.
- Picture resizing needs files on disk: photon's script and wasm are copied unchanged to `bundle/photon/` and the bundle loads photon from there, and Pi's resize worker ships as `bundle/image-resize-worker.js`, beside the bundle's chunks where Pi looks for it.
- The build writes `THIRD-PARTY-NOTICES` from esbuild's list of the files it bundled, and fails when a bundled package has no licence text.

The tests that script a model into the bin entry keep running the unbundled output (`dist/`), which only the checkout builds; the package holds the bundle only.

## Measurements

Informal: single uncontrolled runs of `usher status --json` on the owner's machine took 5.5 to 17.4 s unbundled and 1.5 to 1.9 s from the bundle.

Measured on the owner's machine on 2026-11-29 (Node 24, Windows 11), seven runs per side, one process at a time, alternating, each with an empty home directory, no errors. The baseline is the unbundled output of the same source tree and `node_modules`, not the published 0.2.0. From process start to the `session/new` reply (`initialize` plus `session/new`): median 5.4 s unbundled (4.8 s to 9.7 s), 1.1 s from the bundle (1.1 s to 1.2 s). `status --json` from start to exit: median 2.9 s unbundled, 0.56 s from the bundle. Other programs on the machine were not controlled, and no run was made on a busy machine. The raw runs are recorded on pull request #21.

## Consequences

- A security fix in a dependency reaches users only when Usher publishes again, as it already did with the shrinkwrap 0.2.0 shipped.
- The package carries the licence texts of what it bundles; a new dependency without one fails the build.
- The shrinkwrap is gone: the repository keeps an unpublished `package-lock.json`, and an install runs no dependency's install script, so the README no longer asks for `--ignore-scripts`.

## Ruled out

- **Node's compile cache.** It made the start slower, not faster, with a warm cache.
- **Loading Pi from the bundle Pi ships.** It does not export what Usher's MCP logging needs, and a second copy of pi-mcp beside it broke the note a failed MCP server leaves in the MCP log.
- **A test hook in the bin entry** (an environment variable or flag that loads extra code), so the tests could script a model into the bundle. Anyone who can set an environment variable could then run code in the process that holds the credentials. The bin entry has no such hook; the scripted-model tests run the unbundled output instead.

Source: spec #15 and issue #19.
