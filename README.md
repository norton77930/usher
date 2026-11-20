# Usher

A Pi-based agent that speaks the Agent Client Protocol (ACP) on stdio. P0 ships one built-in profile: a browser agent with no coding tools.

```sh
npm install
npm run build      # emits dist/
npm test           # builds, then runs the offline test suite
node dist/bin.js   # serve ACP on stdin/stdout
```

Credentials come from Pi's own handling (sign in with Pi beforehand, or set the provider's API key variable). Usher keeps its Pi state under `USHER_HOME` (default `~/.usher`).
