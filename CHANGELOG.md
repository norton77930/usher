# Changelog

What each release of Usher changed for the people who use it. Issue and pull request numbers refer to
[norton77930/usher](https://github.com/norton77930/usher).

## Unreleased

- The path rule of `usher code` ignores the case of letters only on Windows, and there it folds at
  least what NTFS folds, so a differently cased path outside the working directory still asks (#58).
- The README is rewritten as an overview; the full behaviour reference moved to
  [docs/usage.md](docs/usage.md). CI runs the test suite on Windows.

## 0.4.2 — 2026-12-02

- Programs an MCP server is started with, and programs a shell tool starts, are found on `PATH`
  only, never in the folder they start in; an MCP server's own `env` decides its `PATH` (#52).
- An extensionless `#!` MCP command found on `PATH` starts again (#52).
- Shell commands of `usher code` get your own `PI_*` variables, not the ones Usher sets (#52).
- An unreadable sign-in file is named at every ACP request and when a session starts (#48, #53).
- Cancelling `session/new` or a turn stops its pending sign-in reads (#53).
- `usher login` and `/logout` read and change Pi's sign-in file under one hold of Pi's lock; advice
  names only commands that succeed, and a refused login leaves no file behind (#54, #47).
- Alt+M stops at auto-edit; text shown in the terminal neutralises bidirectional control
  characters; a deleted working directory is named (#51).

## 0.4.1 — 2026-12-02

- Usher sends no Pi attribution headers from its model requests, and Pi's `/settings` cannot bring
  them back.
- `usher login` refuses to store an API key as a command (`!…`), and such a stored key is reported
  as not used.
- Pi's name no longer shows in the texts of quitting, the tab title, crashes and `/trust`.

## 0.4.0 — 2026-12-02

- **`usher code`**: the coding profile in a terminal, with the three modes ask, auto-edit and
  full-auto, always starting in ask (#25, #30).
- Reading or writing outside the working directory asks first, including Usher's own folders (#26).
- A shell command can be allowed exactly for the rest of the session (#27).
- The project's `AGENTS.md` or `CLAUDE.md` reach the model (#28).
- Coding sessions are stored apart from browser sessions, and `usher code --continue` reopens the
  latest one (#29, #32).
- Sign in with ChatGPT from inside the terminal interface identifies as Usher (#32).
- Programs and shells found in the working directory are never run.
- An API key stored as a command (`!…`) in Pi's sign-in file is never run.
- `usher code` in an unreadable directory stops with one clear line.

## 0.3.0 — 2026-11-30

- Published as one bundle with no runtime dependencies (`npm install -g @norton77930/usher`).
- Pictures and attached page text in a prompt reach the model.
- Temporary provider errors are retried, and long sessions are compacted (#10).
- `usher login` and `usher status --json`; only API keys and Sign in with ChatGPT are used.
- `initialize` is answered before the model runtime exists.
- Model selection, permission prompts and session modes, `session/load` and `session/cancel` over
  ACP, with browser tools coming only from the session's MCP servers (#2–#7).
