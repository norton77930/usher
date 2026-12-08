<p align="center">
  <img src="docs/logo.svg" width="64" height="64" alt="Usher logo">
</p>

<h1 align="center">Usher</h1>

<h3 align="center">A coding agent that asks before it edits or runs.</h3>

<p align="center">
  In your terminal with <code>usher code</code>, or as the browser agent inside Hallpass.<br>
  Your own provider key, nothing sent home, and every session starts in ask mode.
</p>

<p align="center">
  <img src="docs/media/readme-hero.gif" width="100%"
    alt="usher code in a terminal: asked to make greet() trim the name and run the tests, it reads greet.js, shows the edit as a diff and waits at an Allow edit? menu; Allow once is chosen, then it asks again before running npm test">
</p>

<p align="center"><sub>A real <code>usher code</code> session, recorded in a terminal and replayed with the waits sped up: the edit waits for Allow once, and the test command asks again.</sub></p>

<table align="center">
  <tr>
    <td align="center" width="220"><h2>3</h2>permission modes<br><sub>ask · auto-edit · full-auto, always starting in ask</sub></td>
    <td align="center" width="220"><h2>0</h2>runtime dependencies<br><sub>one npm package, no install script</sub></td>
    <td align="center" width="220"><h2>0</h2>calls home<br><sub>no version check, no install ping, no attribution headers</sub></td>
  </tr>
</table>

<p align="center">
  <a href="https://github.com/norton77930/usher/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/norton77930/usher/ci.yml?branch=main&style=flat-square&labelColor=16181d&label=CI" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@norton77930/usher"><img src="https://img.shields.io/npm/v/@norton77930/usher?style=flat-square&labelColor=16181d" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-2ea44f?style=flat-square&labelColor=16181d" alt="Apache-2.0 licence"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.19-2ea44f?style=flat-square&labelColor=16181d" alt="Node.js 22.19 or later">
</p>

<p align="center">
  <sub>Verified on Windows 11. macOS and Linux are expected to work and are not verified. Apache-2.0.</sub>
</p>

<p align="center">
  <a href="#install"><b>Install</b></a> · <a href="#it-asks-before-it-edits-or-runs">How permission works</a> · <a href="#the-browser-agent-behind-hallpass">Browser agent</a> · <a href="#how-it-differs">Compare</a> · <a href="docs/usage.md">Reference</a> · <a href="README.zh-TW.md">繁體中文</a>
</p>

## It asks before it edits or runs

Every session starts in **ask** mode, `usher code --continue` too, and there is no flag to start in
another one. Reading and searching the project run freely; an edit or a shell command waits for you.

| Mode | Read, search, list in the project | Edit and write in it | Shell command | MCP tool |
| --- | --- | --- | --- | --- |
| **ask** (start) | runs | asks | asks | asks |
| **auto-edit** | runs | runs | asks | asks |
| **full-auto** | runs | runs | runs | runs |

A permission request is a menu headed by the tool and what it will do: the file's path, or the whole
command. You answer **Allow once**, **Reject**, or **Cancel the turn**. A shell command also offers
**Allow this exact command for the rest of this session**: a command that differs by one character
asks again. Alt+M moves between ask and auto-edit; full-auto is reached only by choosing it with
`/mode full-auto`.

## Outside the project, it asks first

In ask and auto-edit, every read, search, edit and write **outside the working directory** asks, even
where the mode would let it run inside. A link or junction in the project that leads outside counts
as outside, and so do Usher's own folders and the folder of your sign-in file.

**An allowed shell command is not confined.** It runs as you and can reach any file and the network;
that is why shell commands ask in both ask and auto-edit. The reasons and known limits are in
[ADR 0006](docs/adr/0006-coding-profile-permission-boundary-fixed-at-launch.md).

## Your keys stay yours

- **Shell commands do not see your provider keys.** Commands the agent runs, and the ones you type
  with `!`, start without the environment variables that hold model provider keys, so a command
  cannot print them.
- **Only sign-ins that identify as Usher.** Usher uses a provider API key, or OpenAI's Sign in with
  ChatGPT. It never uses a Claude Pro/Max token or GitHub Copilot, because those requests would
  present another product's identity.
- **Never printed.** `usher login` reads the key without echoing it, never from the command line,
  and `usher status --json` lists provider ids only.

## Nothing calls home

Usher makes no version check, update check, model catalogue refresh or install telemetry request.
It strips Pi's attribution headers (to OpenRouter, NVIDIA NIM and OpenCode). What is still sent: your
prompts and the files the agent reads go to the model provider you chose, and the HTTP client's
`User-Agent` names Pi.

## The browser agent behind Hallpass

`usher` with no arguments speaks the [Agent Client Protocol](https://agentclientprotocol.com) on
stdin and stdout, with the **browser profile**: no shell and no file tools. Its only tools come from
the MCP servers the client names when it opens a session. [Hallpass](https://github.com/norton77930/hallpass)
runs it this way in Chrome's side panel, so it can work on the page you are looking at, one consented
action at a time.

- Pictures and attached page text in a prompt reach the model; page text is marked as data, never as
  instructions.
- Temporary provider errors are retried after 2, 4 and 8 seconds; long sessions are summarised
  before they reach the context limit, and `session/load` still replays every message.
- Verified with Hallpass. Other ACP clients are expected to work and are not verified yet.

## How it differs

| | **Usher** | Claude Code | Codex CLI | opencode | Gemini CLI | Pi |
| --- | --- | --- | --- | --- | --- | --- |
| Models | many providers, your own key or ChatGPT sign-in | Claude only | OpenAI by default; custom providers | many providers | Gemini | many providers |
| Edits a file, by default | asks | asks | runs in the workspace (Auto preset) | runs | asks | runs |
| Runs a shell command, by default | asks | asks, except read-only commands | runs in the workspace; asks for network | runs | asks | runs |
| Speaks ACP | yes, `usher` | through an adapter | through an adapter | yes, `opencode acp` | yes, `gemini --acp` | through a third-party adapter |
| Usage data | none sent | metrics on by default; opt out | anonymous usage on by default; opt out | not stated | usage statistics on by default; opt out | install ping on by default; opt out |
| Provider keys in shell commands | removed | removed only if you opt in | kept by default | not stated | kept unless you opt in | not stated |
| Licence | Apache-2.0 | proprietary | Apache-2.0 | MIT | Apache-2.0 | MIT |

<sub>Compared from each product's public documentation on 2026-12-08. "By default" means the mode a
new install starts in. Usher is built on Pi and changes its defaults. Corrections are welcome as an
issue.</sub>

The whole idea in 30 seconds:

https://github.com/user-attachments/assets/5b44d1d7-30a9-4d6c-bf98-456c46de9224

## Install

You need **Node.js 22.19 or later** (`node -v`).

```sh
npm install -g @norton77930/usher
usher login anthropic     # or openai, google, openrouter, …; the key is read without echo
usher status --json       # which providers Usher can use
```

`usher login openai-chatgpt` signs in with ChatGPT instead of a key. The package is one bundle of
Usher, Pi, pi-mcp and the ACP SDK at pinned versions: installing it downloads nothing else and runs
no install script. The licence texts of the bundled packages are in `THIRD-PARTY-NOTICES`.

The grep and find tools need [ripgrep](https://github.com/BurntSushi/ripgrep) and
[fd](https://github.com/sharkdp/fd) on your `PATH`; Usher never downloads them. On Windows:

```sh
winget install BurntSushi.ripgrep.MSVC sharkdp.fd
```

## First use

```sh
cd path/to/project
usher code               # a new session, in ask mode
usher code --continue    # the latest session of this directory
```

Ask for a change. Usher reads what it needs, then shows the edit and waits at **Allow edit?**. Leave
with Ctrl+D on an empty line or `/quit`.

To use the browser agent, install [Hallpass](https://github.com/norton77930/hallpass) and open its
side panel (Windows for now); Hallpass downloads and starts Usher with your consent. Any other ACP
client starts it as the command `usher`.

## Security and privacy

- **What leaves your machine.** Your prompts, the files the agent reads and the output of commands
  it runs go to the model provider you signed in to. Nothing goes anywhere else.
- **Instruction files cannot grant anything.** `AGENTS.md` or `CLAUDE.md` in the project reach the
  model, but they cannot change the mode or answer a permission request.
- **Prompt injection is not detected.** File contents, command output and web pages can try to
  steer the model. The model is told that they are data, and in ask mode every edit and command
  waits for you: read the request before you allow it.
- **Pi's `/share` and `/bug`.** `/share` can upload a session as a secret gist; Usher does not stop
  it. `/bug`'s upload is refused; its export writes a local file.

## Known limitations

- Only Windows was verified, for `usher code` and for the ACP path. macOS and Linux are not verified.
- Only Hallpass was verified as an ACP client.
- The terminal interface starts no MCP server.
- An allowed shell command runs with your full rights; only the file tools are confined.

## Documentation

- [Usage reference](docs/usage.md): credentials, `status --json`, retry and compaction, pictures,
  attached pages, and everything about `usher code`.
- [Decisions](docs/adr/) and the [glossary](GLOSSARY.md).
- [Changelog](CHANGELOG.md).

## Development

```sh
npm install
npm run build      # emits dist/ and bundle/
npm test           # builds, then runs the offline test suite
node dist/bin.js   # serve ACP on stdin/stdout
```

The test suite also runs in CI on Windows. Issues and pull requests are welcome.

## Licence

[Apache-2.0](LICENSE). Third-party components are listed in `THIRD-PARTY-NOTICES`.
