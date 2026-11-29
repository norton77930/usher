# Use API keys and Sign in with ChatGPT only; leave other subscription sign-ins alone

Pi's auth file can hold subscription sign-ins that other tools put there: Claude Pro/Max, the Codex CLI sign-in, xAI's subscription, GitHub Copilot. Pi would send some of them with another product's identity (a Claude Pro/Max token goes out as Claude Code, Copilot requests present Visual Studio Code). Usher therefore uses only a provider API key or OpenAI's Sign in with ChatGPT, ignores a Claude Pro/Max token however it is supplied, and does not overwrite another tool's sign-in unless asked with `--replace`.

## Consequences

- A provider that has only such a sign-in has no usable models, although Pi itself could use it.
- This differs from the P0 spec's user story 28 ("use a subscription login I already made through Pi"), which was written before the decision.

Source: Hallpass decision D-042-6; commits 56ace76, 6ac5bca and 9afa8c6; the README's "Credentials" section.
