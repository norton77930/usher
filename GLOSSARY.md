# Usher

Usher is an agent built on the Pi SDK that an ACP client launches as a subprocess, and that the owner can also open in a terminal to program with. This glossary fixes the words used for its parts and for what a client sees of it.

## Language

### Parts

**Profile**:
A declarative description of one agent flavour: its tools, its system prompt and its modes. Usher has two built-in profiles. Which one a process uses is fixed by the command that started it, and nothing changes it afterwards.
_Avoid_: Preset, persona, agent type

**Browser profile**:
The profile for tasks in the user's web browser, served to an ACP client by the bin entry. It has no shell and no file tools.
_Avoid_: Browser agent, browser mode

**Coding profile**:
The profile for programming: it reads, searches, edits and writes files and runs shell commands. It is opened only by `usher code`, in the terminal interface, and works on the working directory.
_Avoid_: Code mode, coding agent, dev profile

**Tool source**:
Where a profile's tools come from, besides any tools built into the profile. Both built-in profiles have one: the MCP servers named when a session is opened.
_Avoid_: Tool provider, plugin

**ACP adapter**:
The part that translates between ACP and a Pi session. It takes a profile as input and knows nothing about what the profile is for.
_Avoid_: Bridge, server, ACP layer

**Bin entry**:
The command an ACP client launches to get Usher, with the browser profile, on stdin and stdout: `usher` with no arguments.
_Avoid_: Launcher, CLI (the CLI is `usher login` and `usher status`)

**Terminal interface**:
The screen that `usher code` opens in the user's terminal to hold a Session, for the coding profile. It asks its permission requests as a menu.
_Avoid_: TUI, console, REPL, CLI (the CLI is `usher login` and `usher status`)

**Working directory**:
The directory where `usher code` was started: the project the coding profile works on. Reading and writing files outside it asks first, in every mode but the one that asks nothing.
_Avoid_: Workspace, project root, cwd

### A conversation

**Session**:
One conversation with Usher in one profile, kept on disk and reopened by its id. A session of one profile is never opened by the other.
_Avoid_: Conversation, thread, chat

**Turn**:
Everything from one prompt to its stop reason, including every model request and tool call in between.
_Avoid_: Run, request, round

**Tool round**:
One model reply that calls tools, together with those tool calls. A turn has zero or more.
_Avoid_: Step, iteration

**Mode**:
A session setting that decides which tool calls ask for permission before they run. Each profile has its own modes.
_Avoid_: Permission level, policy

**Permission request**:
The question Usher asks before a tool call that the current mode gates: sent to the ACP client in the browser profile, shown as a menu in the terminal interface. The answer allows the call once, rejects it once, or cancels the turn. For a shell command of the coding profile it can also allow that exact command for the rest of the session.
_Avoid_: Approval, consent prompt, confirmation

**Replay**:
The earlier messages of a session, sent to the client again when it loads the session.
_Avoid_: History sync, restore

**Compaction**:
Replacing the older part of a session, as the model sees it, with a summary. The session on disk and the replay keep every message.
_Avoid_: Summarisation, truncation, pruning

### Sign-in

**Sign-in**:
A credential for one model provider. Usher uses two kinds: a provider API key and OpenAI's Sign in with ChatGPT.
_Avoid_: Login (the command), auth, account

**Usable provider**:
A provider for which Usher would use a credential it can find.
_Avoid_: Configured provider, available provider
