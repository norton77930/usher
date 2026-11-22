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

```sh
node dist/bin.js login anthropic        # asks for the API key without echoing it
printf '%s\n' "$KEY" | node dist/bin.js login anthropic   # or reads it from stdin
node dist/bin.js login openai-chatgpt   # Sign in with ChatGPT: prints an address to open
```

A new session with no model chosen starts with the first usable entry of a small table in `src/model-options.ts`: Claude Sonnet, then OpenAI's and Google's current general models. When none of them is usable, Pi picks.

To see which providers Usher can use:

```sh
node dist/bin.js status --json
# {"version":1,"providers":[{"id":"anthropic","usable":true},{"id":"openai","usable":false},...]}
```

`status --json` prints exactly one JSON object on stdout and exits 0. It lists every provider that has models. `usable` is true only when Usher would use a credential for that provider, after the rule above. The output holds provider ids only, never a credential. It makes no network call and does not refresh a sign-in.

The key is never taken from the command line. `login` stores it in Pi's auth file and prints only the outcome, on stderr. A provider or sign-in Usher does not use is refused with the reason, and the exit code is 1. Unknown arguments print the usage, with exit code 2.

## Retry and compaction

A model request that fails with a temporary provider error (rate limit, overload, a 5xx status, a dropped stream) is sent again after 2 s, 4 s and 8 s, so a turn waits at most 14 s per model request before the error reaches the client. Other errors fail the turn at once, as before. The retry happens between model requests: a tool call that already ran is not run again and its permission is not asked again, and a tool call in the failed reply never runs. `session/cancel` during the wait ends the turn as `cancelled` at once. If the failed reply had already shown text, a short note follows it before the retried reply; the client cannot take back text it has shown.

When a conversation comes within 16 384 tokens of the model's context window, Usher asks the model for a summary of the older part, and from then on the model sees the summary and about the last 20 000 tokens. This is checked at the end of a turn, before a prompt's first model request, and between the tool rounds of a turn. The prompt response waits for the summary; `session/cancel` stops it, and the next turn compacts first instead. The summary is never sent to the client. A reply cut at a length limit below the model's maximum (the request was clamped to the room left in the context) is compacted for and retried once, with the same note; when there is nothing to compact, the turn ends as `max_tokens`, and the cut reply stays on screen and in `session/load` but is no longer part of what the model sees. The session file keeps every message, and `session/load` replays all of them as text, not the summary; a reply that a retry replaced with text is not replayed, and one whose retry failed or was cancelled before any text is.
