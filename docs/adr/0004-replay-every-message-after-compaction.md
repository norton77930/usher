# Retry and compaction happen between model requests, and replay keeps every message

P0 turned off Pi's retry and compaction because both run inside a turn, where they could cross a cancel or an open permission request. They are on since 0.1.0 under two rules. A retry is made only between model requests: a tool call that already ran is not run again, its permission is not asked again, and a tool call in the failed reply never runs. Compaction changes only what the model sees: the summary is never sent to the client, the session on disk keeps every message, and a loaded session replays all of them.

The alternative for replay was to show the client the summary in place of the older messages, as the model sees them. Issue #10 records the choice (replay all of them) but not the reason for it.

Source: issue #10; commits ff6039d, 8c0230c and 5722f13.
