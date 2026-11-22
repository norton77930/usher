# Usher

A Pi-based agent that speaks the Agent Client Protocol (ACP) on stdio. P0 ships one built-in profile: a browser agent with no coding tools.

```sh
npm install
npm run build      # emits dist/
npm test           # builds, then runs the offline test suite
node dist/bin.js   # serve ACP on stdin/stdout
```

Usher keeps its Pi state under `USHER_HOME` (default `~/.usher`).

## Credentials

Credentials come from Pi's own handling: Pi's auth file (`auth.json` in Pi's agent directory, `PI_CODING_AGENT_DIR` or `~/.pi/agent`) and each provider's API key environment variable. Usher never prints a credential.

Usher uses two kinds of sign-in only:

- a provider API key, stored by `usher login` or set in the provider's environment variable;
- OpenAI's Sign in with ChatGPT.

Other subscription sign-ins found in Pi's auth file are left alone and not used: Claude Pro/Max, the Codex CLI sign-in (`openai-codex`), xAI's subscription, and any other provider's sign-in. GitHub Copilot is not used with any credential, because its requests present Visual Studio Code. A provider with only such a sign-in has no usable models. A prompt then fails with an error that names the provider and the kind of sign-in, never its value. A provider's API key environment variable still works when such a sign-in is stored.

A Claude Pro/Max token is never used, however it is supplied, because Pi would send it with Claude Code's identity. `ANTHROPIC_OAUTH_TOKEN` is ignored. A key containing `sk-ant-oat` is ignored too, whether it is stored as an API key or set in `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or another variable a provider on Anthropic's API reads. Pi then moves on to its next source, as if the variable were unset. `usher login` refuses to store such a token and does not echo it.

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

`status --json` prints exactly one JSON object on stdout and exits 0. It lists every provider that has models. `usable` is true only when Usher would use a credential for that provider, after the rule above. The output holds provider ids only, never a credential. It makes no network call and does not refresh a sign-in. It only reads Pi's auth file: it takes no lock, creates no file, and does not run a key stored as a command (`!…`). Such a key counts as usable because it is there. When the auth file is damaged, `status` prints nothing on stdout, writes one line on stderr that quotes nothing from the file, and exits 1.

The key is never taken from the command line. `login` stores it in Pi's auth file and prints only the outcome, on stderr. A provider or sign-in Usher does not use is refused with the reason, and the exit code is 1. Unknown arguments print the usage, with exit code 2.
