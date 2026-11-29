# Depend on the published Pi SDK at a pinned version, not on the Pi fork

Usher creates its sessions through the published npm package `@earendil-works/pi-coding-agent`, pinned to an exact version, and the ACP SDK is pinned the same way to the version Hallpass uses. The alternative was to build on the owner's Pi fork, which would have made every Pi upgrade a fork merge. With the published package an upgrade is a version bump, and a fix to Pi core goes to the fork and upstream, never into Usher.

From 0.3.0 the published package bundles the pinned Pi SDK instead of depending on it; see ADR 0005.

Source: issue #1, "Shape and dependencies" and user story 46.
