# The coding profile asks before edits, shell commands and anything outside the working directory, and is chosen by the launch command only

The coding profile reads, searches, edits and writes files and runs shell commands, so unlike the browser profile (ADR 0002) its boundary cannot be "no such tools". It is a permission boundary instead, decided in one place that knows nothing about ACP or the terminal, and it is kept away from the browser profile by fixing the profile when the process starts.

## The boundary

A session has one of three modes and always starts in ask. There is no flag to start in another mode; the user changes it from inside a session.

| Mode | Read, search and list in the working directory | Edit and write in it | Shell command | MCP tool | Any other tool |
|---|---|---|---|---|---|
| ask (start) | run | ask | ask | ask | ask |
| auto-edit | run | run | ask | ask | ask |
| full auto | run | run | run | run | run |

Outside the working directory, every read, search, listing, edit and write asks in ask and auto-edit. A path is resolved the way Pi's file tools resolve it, then through links and junctions, before it is compared with the working directory's real path. A path that does not exist yet is judged by its nearest existing ancestor. A path that cannot be resolved asks, and so does a network or device path on Windows, which is not looked up at all, for any file tool (read included, which otherwise tries variants of a name it cannot find).

In the terminal interface the working directory is the directory `usher code` was started in, for every session it opens: the first, one opened with `--continue`, `/new`, `/resume`, `/fork` or `/import`, whatever directory the session's file names. The permission check, the file and shell tools and the instruction files all use it. Pi asks before it opens a session whose file names a directory that no longer exists; both ways on that it offers (continue, or fork) also run in the working directory.

Usher's own folders count as outside even where the working directory contains them: Usher's home, its Pi agent directory, and Pi's agent directory where the sign-in file lives. A grep or find whose search root contains one of them asks too.

A shell permission request can also allow the command for the rest of the session. That covers only a later call of the same tool with exactly the same input (the same command text, character for character, and the same timeout). It is kept in memory: a new session, a session opened again and `usher code --continue` all start with nothing allowed.

Shell tools, and the commands the user types with `!` in the terminal interface, run without the variables Pi reads provider credentials from (each provider's API key variables that are set, and Amazon Bedrock's key variables) and without `PI_PACKAGE_DIR`. Variables Pi does not read as credentials still reach a command, for example `GOOGLE_APPLICATION_CREDENTIALS` or `AWS_PROFILE`, and a command can use whatever they point to.

In the terminal interface, a program Pi starts by name alone, such as ripgrep and fd for grep and find or git for the branch in the footer, is found on `PATH` only. Windows would first look in the folder the program is started in (the working directory, or the folder grep searches), so a project's own `rg.exe` would run in its place, unasked and with Usher's whole environment. The setting that does this reaches shell commands only when the user had set it before Usher started, so a command finds a program as in the user's terminal (such as a project's `gradlew` or `setenv.bat` run from `cmd`). Pi finds the shell of its shell tools and of `!` commands (PowerShell, and bash when Git Bash is not in Program Files) with `where`, which looks in its own folder first whatever that setting says. Usher therefore never runs a shell that lies in the working directory itself: the command fails with one line naming that file. Folders beneath it are not refused, because `where` does not look there. PowerShell is looked up once for this check and again by Pi when the command runs, so a shell put in the folder between the two is not caught. Pi also runs an API key stored in its auth file as a command (`!…`) to get the key, with the same shell lookup and Usher's whole environment; Usher does not support such a key at all, on any platform. Usher never lets Pi resolve a stored key: it reads the file itself and decides from the very value it would resolve (`usher status` uses Pi's read-only store, which runs nothing), so nothing runs even when the file is damaged or changes meanwhile: the key is left unresolved, as a failing command leaves it, and a prompt from an editor that needs the key says why.

An allowed shell command is not confined. It runs as the user: it can read and write anywhere the user can and reach the network. The rule about the working directory applies to the file tools only. This is why shell commands ask in both modes that ask.

Instruction files (`AGENTS.md`, `CLAUDE.md`) reach the model, but they cannot change the mode or answer a permission request; the system prompt says so, and nothing in Usher reads a mode from them.

## The profile is fixed at launch

`usher` with no arguments serves the browser profile over ACP, as before. `usher code` opens the coding profile in the terminal interface. No ACP method, environment variable, settings file, instruction file or message selects or changes the profile, so nothing a web page puts in front of the browser profile can turn its session into one with a shell. The two profiles keep their sessions in separate stores, and each opens only its own: an id from the other store is an unknown session. There is no ACP entry for the coding profile in this version.

## Known limits

- A hard link inside the working directory to a file outside it is judged inside: a hard link is not a link that resolving the path can see.
- A path is judged before its tool runs, and all calls of one tool round are judged before any of them runs. A shell command allowed in a tool round that creates a link, followed in the same round by a read through that link, is therefore not caught.
- For a search, only its root is judged. Links or junctions inside the search root are not followed by the check; what the search then reaches through them is up to ripgrep and fd.
- A `PATH` entry that is itself relative, such as `.`, is the user's own set-up and is searched as written: through it, a program in the folder a program is started in can still take the place of one Pi starts by name.
- Only Windows was verified. macOS and Linux were not.

## Ruled out for now

- **A mode in which a model judges each action** (like Claude Code's auto mode). Spec #22 leaves it out of scope without recording a reason.
- **Allowing commands by prefix or pattern.** A similar-looking command can do something else entirely; only the exact command is allowed for the session.
- **A start-up flag for the mode.** Every session starts in ask, so no one begins in full auto by accident.
- **A sandbox for shell commands.** Out of scope in spec #22; instead the README says plainly that an allowed command is not confined.

Source: spec #22 and tickets #24 to #32.

## Amendment, 2026-12-02 (spec #48, ticket #52)

The `PATH`-only lookup of programs started by name alone also holds on the ACP path, not only in the terminal interface: Pi's shell tools, ripgrep and fd, and the command of each MCP server named in session/new or session/load. An MCP server's command named alone is looked for on the `PATH` of that server's own environment, never in the folder the session is opened in; when it is not there, session/new fails with a message naming the command. Shell commands (the shell tools and `!`) get the user's own values of the `PI_*` variables Usher sets for its own Pi (`PI_OFFLINE`, `PI_SKIP_VERSION_CHECK`, `PI_CODING_AGENT_DIR`), or none when the user set none, not Usher's.
