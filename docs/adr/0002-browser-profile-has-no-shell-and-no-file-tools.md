# The browser profile has no shell and no file tools, and takes tools only from the session's MCP servers

A web page can inject instructions into an agent that reads it. Instead of relying on the system prompt to resist that, the browser profile turns off every Pi coding tool and offers the model exactly the tools that the MCP servers named in `session/new` list. Usher even hides the extra resource tools Pi would add for such a server. The worst an injected instruction can then do is drive the browser tools, each of which can be put behind a permission request.

## Consequences

- A file the client names in a prompt cannot be read by Usher in this profile.
- Any tool Usher adds of its own to this profile widens what a page can reach, so it needs its own decision.
- Shell and file tools live in a separate profile, the coding profile, which only `usher code` opens and nothing can switch a browser session to; see ADR 0006.

Source: issue #1, "Browser profile", user stories 31 to 34 and "Further Notes" (prompt injection).
