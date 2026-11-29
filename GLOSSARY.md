# Usher

Usher is an agent built on the Pi SDK that an ACP client launches as a subprocess. This glossary fixes the words used for its parts and for what a client sees of it.

## Language

### Parts

**Profile**:
A declarative description of one agent flavour: its tools, its system prompt and its modes.
_Avoid_: Preset, persona, agent type

**Browser profile**:
The profile for tasks in the user's web browser. It has no shell and no file tools.
_Avoid_: Browser agent, browser mode

**Tool source**:
Where a profile's tools come from. The browser profile has one: the MCP servers the client names when it opens a session.
_Avoid_: Tool provider, plugin

**ACP adapter**:
The part that translates between ACP and a Pi session. It takes a profile as input and knows nothing about what the profile is for.
_Avoid_: Bridge, server, ACP layer

**Bin entry**:
The command an ACP client launches to get Usher on stdin and stdout.
_Avoid_: Launcher, CLI (the CLI is `usher login` and `usher status`)

### A conversation

**Session**:
One conversation between a client and Usher, kept on disk and reopened by its id.
_Avoid_: Conversation, thread, chat

**Turn**:
Everything from one prompt to its stop reason, including every model request and tool call in between.
_Avoid_: Run, request, round

**Tool round**:
One model reply that calls tools, together with those tool calls. A turn has zero or more.
_Avoid_: Step, iteration

**Mode**:
A session setting that decides which tool calls ask for permission before they run.
_Avoid_: Permission level, policy

**Permission request**:
The question Usher sends the client before a tool call that the current mode gates. The answer allows the call once, rejects it once, or cancels the turn.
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
