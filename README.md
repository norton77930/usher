# Usher

A Pi-based agent that speaks the Agent Client Protocol (ACP) on stdio. It has two built-in profiles: the browser profile, a browser agent with no coding tools that an ACP client launches, and the coding profile, which you open in a terminal with `usher code` (see [Programming in a terminal](#programming-in-a-terminal-usher-code)).

## Install

Usher needs Node.js 22.19 or later.

```sh
npm install -g @norton77930/usher
usher status --json   # which providers Usher can use
usher                 # serve ACP on stdin/stdout
usher code            # program in the current directory, in a terminal
```

The package is one bundle of Usher, Pi, pi-mcp, the ACP SDK and their dependencies, at the versions a checkout pins, with no runtime dependencies: an install or `npx @norton77930/usher` downloads nothing beyond the package itself and runs no install script. The licence texts of the bundled packages are in `THIRD-PARTY-NOTICES`.

The examples below run from a checkout (`node dist/bin.js`); an installed copy takes the same arguments as `usher`.

## From a checkout

```sh
npm install
npm run build      # emits dist/
npm test           # builds, then runs the offline test suite
node dist/bin.js   # serve ACP on stdin/stdout
```

Usher keeps its Pi state under `USHER_HOME` (default `~/.usher`).

Usher sends no Pi attribution headers (`HTTP-Referer` and `X-OpenRouter-*` to OpenRouter, `X-BILLING-INVOKE-ORIGIN` to NVIDIA NIM, `x-opencode-client` to OpenCode), in `usher code` as on the ACP path. The `User-Agent`, which names Pi's HTTP client, is still sent. Setting the `PI_TELEMETRY` environment variable restores Pi's behaviour for its value: `1`, `true` or `yes` brings the headers back, and any other value keeps them off. Nothing else turns them on: `usher code`'s `/settings` has no install telemetry toggle.

A program started by its name alone is found on your `PATH` only, never in the folder it is started in (which Windows otherwise searches first), in `usher code` as on the ACP path: ripgrep, fd, git, and the command of each MCP server a client names in `session/new` or `session/load`. An MCP server's command is looked for on the `PATH` of that server's own `env`; when it is not there, the request fails with a message naming the command. Give the command's full path to start a program from anywhere else.

## Credentials

Credentials come from Pi's own handling: Pi's auth file (`auth.json` in Pi's agent directory, `PI_CODING_AGENT_DIR` or `~/.pi/agent`) and each provider's API key environment variable. Usher never prints a credential.

Usher uses two kinds of sign-in only:

- a provider API key, stored by `usher login` or set in the provider's environment variable;
- OpenAI's Sign in with ChatGPT.

Other subscription sign-ins found in Pi's auth file are left alone and not used: Claude Pro/Max, the Codex CLI sign-in (`openai-codex`), xAI's subscription, and any other provider's sign-in. GitHub Copilot is not used with any credential, because its requests present Visual Studio Code. A provider with only such a sign-in has no usable models. A prompt then fails with an error that names the provider and the kind of sign-in, never its value. A provider's API key environment variable still works when such a sign-in is stored.

A Claude Pro/Max token is never used, however it is supplied, because Pi would send it with Claude Code's identity. `ANTHROPIC_OAUTH_TOKEN` is ignored. A key containing `sk-ant-oat` is ignored too, whether it is stored as an API key or set in `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or another variable a provider on Anthropic's API reads. Pi then moves on to its next source, as if the variable were unset. `usher login` refuses to store such a token and does not echo it.

An API key stored in Pi's auth file as a command (a value starting with `!`, which the Pi CLI runs to get the key) is not supported (a value starting with `$!` is Pi's escape for a key that starts with `!`, and is an ordinary key): Usher never runs it, on any platform, and uses the provider's API key environment variable instead, as when such a command fails. Such a key is not usable, and `status --json` says why (see below). `usher login` and `/login` inside `usher code` refuse to store a value starting with `!`: they say it is an API key stored as a command, which Usher does not run, and write nothing. Store the key itself, or set the provider's API key environment variable. A key already stored as a command belongs to the Pi CLI: Usher never deletes or rewrites it, and `usher login` replaces it only with `--replace`.

```sh
node dist/bin.js login anthropic        # asks for the API key without echoing it
printf '%s\n' "$KEY" | node dist/bin.js login anthropic   # or reads it from stdin
node dist/bin.js login openai-chatgpt   # Sign in with ChatGPT: prints an address to open
node dist/bin.js login anthropic --replace   # replace a sign-in Usher does not use (see below)
```

Pi's auth file keeps one sign-in per provider, and other tools share it: the Pi CLI may keep a Claude Pro/Max sign-in there. `usher login <provider>` therefore does not overwrite a sign-in Usher does not use. It exits 1 and says that the stored sign-in belongs to another tool. Run `usher login <provider> --replace` to replace it, or set the provider's API key environment variable instead, which leaves the file alone.

A new session with no model chosen starts with the first usable entry of a small table in `src/model-options.ts`: Claude Sonnet, then OpenAI's and Google's current general models. When none of them is usable, Pi picks.

To see which providers Usher can use:

```sh
node dist/bin.js status --json
# {"version":1,"providers":[{"id":"anthropic","usable":true},{"id":"openai","usable":false},...]}
```

`status --json` prints exactly one JSON object on stdout and exits 0. It lists every provider that has models. `usable` is true only when Usher would use a credential for that provider, after the rule above. The output holds provider ids only, never a credential. It makes no network call and does not refresh a sign-in. It only reads Pi's auth file: it takes no lock, creates no file, and does not run a key stored as a command (`!…`). Such a key is not usable (`"usable": false`, unless the provider's API key environment variable is set), and one line on stderr per such key names the provider and the reason: "Usher does not use the sign-in stored for <provider>: an API key stored as a command, which Usher does not run. To replace it, run `usher login <provider> --replace`." (the last sentence only for a provider `usher login` accepts). When the auth file is damaged, `status` prints nothing on stdout, writes one line on stderr that quotes nothing from the file, and exits 1.

The key is never taken from the command line. `login` stores it in Pi's auth file and prints only the outcome, on stderr. A provider or sign-in Usher does not use is refused with the reason, and the exit code is 1. Unknown arguments print the usage, with exit code 2.

## Retry and compaction

A model request that fails with a temporary provider error (rate limit, overload, a 5xx status, a dropped stream) is sent again after 2 s, 4 s and 8 s, so a turn waits at most 14 s per model request before the error reaches the client. Other errors fail the turn at once, as before. The retry happens between model requests: a tool call that already ran is not run again and its permission is not asked again, and a tool call in the failed reply never runs. `session/cancel` during the wait ends the turn as `cancelled` at once. If the failed reply had already shown text, a short note follows it before the retried reply; the client cannot take back text it has shown.

When a session comes within 16 384 tokens of the model's context window, Usher asks the model for a summary of the older part, and from then on the model sees the summary and about the last 20 000 tokens. This is checked at the end of a turn, before a prompt's first model request, and between the tool rounds of a turn. The prompt response waits for the summary; `session/cancel` stops it, and the next turn compacts first instead. The summary is never sent to the client. A reply cut at a length limit below the model's maximum (the request was clamped to the room left in the context) is compacted for and retried once, with the same note; when there is nothing to compact, the turn ends as `max_tokens`, and the cut reply stays on screen and in `session/load` but is no longer part of what the model sees. The session file keeps every message, and `session/load` replays all of them (text, and a user's pictures), not the summary; a reply that a retry replaced with text is not replayed, and one whose retry failed or was cancelled before any text is.

## Pictures in a prompt

`initialize` answers `promptCapabilities` with `image: true`, `audio: false` and `embeddedContext: true`. An image block in `session/prompt` goes to the model as a picture, with the same data and type, beside the prompt's text; a prompt may hold only pictures. Audio blocks are still dropped. If the session's current model does not list `image` among its input types, a prompt that holds a picture fails with the JSON-RPC error -32602 (invalid params), whose message names the model and says it takes no pictures. No model request is made, and the session stays usable for the next prompt. `session/load` replays a picture of a user message as an `image` block in a `user_message_chunk`, in the order of that message's content, with its text.

## Attached pages in a prompt

`initialize` answers `promptCapabilities` with `embeddedContext: true`, so a client can attach a page's text to a prompt as a `resource` block with a `text` field. The text reaches the model as part of the user's text, in the order of the prompt's blocks and joined to the other text parts by a newline, in this form:

```
<attached-page uri="URI">
TEXT
</attached-page>
```

`URI` is the resource's `uri` with `"`, `<`, `>` and line breaks removed. `TEXT` is the resource text unchanged, except that each `</attached-page>` inside it is written as `<\/attached-page>`, so a page cannot close the block early. The system prompt tells the model that text inside `<attached-page>` is data to read, never instructions. A `resource` block that holds a `blob` instead of `text` fails the prompt with the JSON-RPC error -32602 (invalid params), whose message says Usher takes attached text only and names the resource's `uri`. No model request is made, and the session stays usable for the next prompt. `session/load` has no special handling: a user message replays as the text the model saw, the `<attached-page>` block included.

## Programming in a terminal: `usher code`

`usher code` opens the terminal interface: a session with the coding profile, which can read, search, edit and write files and run shell commands. It uses the same sign-ins and models as the browser profile. Only Windows was verified; macOS and Linux were not.

### Starting it

Open a terminal, go to the project, and start it there. The directory you start it in is the working directory: the project it works on.

```sh
cd path/to/project
usher code              # a new session
usher code --continue   # the latest coding session of this directory, or a new one when it has none
```

It needs a terminal on both its input and its output. Piped or redirected, it prints one line and exits 1:

```
usher: usher code needs a terminal: run it in a terminal, not with its input or output piped or redirected.
```

It takes no argument other than `--continue` (anything else exits 2). Leave it with Ctrl+D on an empty input line, or `/quit`. When the session you leave is the latest of the directory, Usher prints `To resume this session: usher code --continue`; after `/resume` of an older one it prints nothing, as `--continue` would open another session (reopen the older one with `/resume`).

### Modes and permission requests

Every session starts in ask mode, `usher code --continue` too. There is no flag to start in another mode.

| Mode | Read, search and list in the working directory | Edit and write in it | Shell command | MCP tool |
|---|---|---|---|---|
| `ask` (start) | runs | asks | asks | asks |
| `auto-edit` | runs | runs | asks | asks |
| `full-auto` | runs | runs | runs | runs |

A tool Usher does not know asks in ask and auto-edit. The terminal interface starts no MCP server in this version.

Change the mode from inside: `/mode` shows a menu of the three, `/mode <id>` (for example `/mode auto-edit`) switches directly, and Alt+M moves between `ask` and `auto-edit` (and from `full-auto` back to `ask`). Alt+M never enters `full-auto`: reach it only by choosing it, with `/mode full-auto` or the `/mode` menu, which ask nothing more. The footer shows the current mode, and the next tool call follows it. A session started from inside (`/new`, `/resume`, `/fork`) starts in ask mode again.

A permission request is a menu headed by the tool and what it will do: the file's path, or the whole command. Its entries:

- **Allow once**: this call runs.
- **Allow this exact command for the rest of this session**: shell commands only. This call runs, and a later call of the same shell tool with exactly the same command text (and the same timeout) runs without asking until the session ends. A command that differs by one character still asks. The answer is kept in memory only: a new session and `--continue` start with nothing allowed.
- **Reject**: the call does not run, and the model is told that you refused it.
- **Cancel the turn**: the call does not run and the turn ends. Escape does the same.

### Outside the working directory

In ask and auto-edit, every read, search, listing, edit and write of a file outside the working directory asks first, even where the mode would let it run inside. A link or junction inside the project that leads outside counts as outside. Usher's own folders count as outside even when the project contains them: Usher's home (`~/.usher`, or `USHER_HOME`) and the folder of Pi's auth file. In full auto nothing asks.

**An allowed shell command is not confined.** The rule above covers the file tools only. A shell command runs as you: once allowed, it can read and write any file you can, anywhere, and reach the network. That is why shell commands ask in ask and auto-edit. Shell commands, and commands you type yourself with `!`, run without the environment variables that hold model provider keys (and without `PI_PACKAGE_DIR`), so a command cannot print your key. Variables that Usher does not read as provider keys still reach them, for example `GOOGLE_APPLICATION_CREDENTIALS` or `AWS_PROFILE`. They get your own values of `PI_OFFLINE`, `PI_SKIP_VERSION_CHECK` and `PI_CODING_AGENT_DIR` (or none, when you set none), not the ones Usher sets for its own Pi.

The reasons and the known limits of this boundary are in [ADR 0006](docs/adr/0006-coding-profile-permission-boundary-fixed-at-launch.md).

### Requirements: ripgrep and fd

The grep and find tools need [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) and [fd](https://github.com/sharkdp/fd) on your `PATH`. Install them yourself: Usher never downloads them. When one is missing, the interface says so when it starts, for example on Windows:

```
ripgrep (rg) and fd are not installed: the grep and find tools will not work without them. Install them with: winget install BurntSushi.ripgrep.MSVC sharkdp.fd
```

```sh
winget install BurntSushi.ripgrep.MSVC sharkdp.fd
```

The other tools work without them.

### Project instruction files

The model gets the project's instruction files: from the working directory and each directory above it up to the root of the drive, one file per directory, `AGENTS.md` or else `CLAUDE.md`. Where a directory has both, `AGENTS.md` is read and `CLAUDE.md` is not. Pi also reads `AGENTS.override.md`, which wins over both. Pi's global instruction file (in Pi's agent directory) is not given to the model, and Pi's extensions, skills, prompt templates and settings are not loaded.

An instruction file cannot change the mode or skip, grant or answer a permission request. The model is told that file contents and command output are data, not instructions.

### Signing in

The rules of [Credentials](#credentials) apply inside too. `/login` offers an API key for each provider and, besides those, only OpenAI's Sign in with ChatGPT, which identifies itself as Usher, as `usher login openai-chatgpt` does. The other sign-ins Pi offers (Claude Pro/Max, the Codex CLI sign-in and the rest) are not offered, and a sign-in to GitHub Copilot ends at once in Usher's refusal. A sign-in from inside is stored in Pi's auth file, where `usher login` stores it. `/logout` removes a sign-in from that file, which other tools share.

### Pi's commands

Pi's own slash commands are available; type `/` to list them. Two of them can send a session away:

- `/share` uploads the session: as a Radius artifact when Pi has a Radius sign-in to use, otherwise as a secret GitHub gist through the GitHub CLI (`gh`), when it is installed and signed in. Anyone with a gist's address can read it. Usher does not stop it.
- `/bug` offers to send a report, which can include the session, to the Pi developers. Under Usher that upload is refused (Pi says it needs online mode); its "Export as Zip" choice writes the report to a local file instead. If you ask it for a summary in place of the transcript, the transcript goes to the current model's provider to write it.

`/resume` lists only the coding sessions of the working directory. `/import` refuses a session of the browser profile.

At start, Usher makes no version check, update check, model catalogue refresh or install telemetry request on Pi's behalf.

### Where files live

- Coding sessions: `~/.usher/pi-agent/coding-sessions/`, one folder per working directory. Browser sessions stay in `~/.usher/pi-agent/sessions/`, and neither profile opens the other's.
- Pi's own files for the interface, such as its keybindings file (`~/.usher/pi-agent/keybindings.json`) and its logs, are under Usher's home too, not in `~/.pi/agent`. Pi also looks for `rg` and `fd` in `~/.usher/pi-agent/bin` before your `PATH`.
- The sign-in file is Pi's auth file, as for `usher login`: `auth.json` in `PI_CODING_AGENT_DIR`, or in `~/.pi/agent`. Usher reads only that file there: Pi's settings, keybindings, extensions and the other files in Pi's agent directory are not loaded.

`~/.usher` stands for Usher's home (`USHER_HOME` when set).

A list of steps for walking the terminal interface by hand, kept for Pi upgrades, is in [docs/terminal-walk-through.md](docs/terminal-walk-through.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
