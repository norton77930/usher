# Walking the terminal interface by hand

The terminal interface (`usher code`) has no automated test: it needs a real terminal and a real model. Walk this list once on the bundle with a real model before a release that changes it, and again whenever Pi is upgraded. Note the Usher and Pi versions, the date, and every step whose result differs from what is written here.

Only Windows has been walked. Last walk: 2026-12-01, Usher 0.4.0 with Pi 1.5.2, Windows 11, Anthropic's `claude-haiku-5-5`, every step through Windows' pseudo console (ConPTY) driven by a script, not typed in a terminal window. The walk also included a short walk in a real Windows Terminal window, and a check of the leaving line after the fix (commits 1848292 and fa8b6aa, "leaving and crash hints never fail or name Pi"). The commands below are for PowerShell; `!` commands inside the interface run in Pi's bash (Git Bash on Windows).

## Before you start

- A checkout with `npm install` and `npm run build` done. The steps run the bundle: `node <checkout>\bundle\bin.js`, written `usher` below. An installed copy works the same.
- A usable sign-in: `usher status --json` lists at least one provider with `"usable":true`.
- `rg` and `fd` on `PATH`, or expect the notice in step 2.
- A scratch project and a file outside it:

```powershell
$walk = Join-Path $env:TEMP "usher-walk"
New-Item -ItemType Directory -Force $walk | Out-Null
$walk = (Get-Item -LiteralPath $walk).FullName
Set-Content (Join-Path $walk "note.txt") "first"
Set-Content (Join-Path $env:TEMP "usher-walk-outside.txt") "outside"
Set-Location $walk
```

The `Get-Item` line makes `$walk` the long path: in Windows PowerShell 5.1 a `TEMP` written as a short (8.3) path makes `Set-Location $walk` report that the path does not exist.

## Steps

1. **Without a terminal.** Run `"hi" | usher code`, then `$LASTEXITCODE`.
   Expect one line, `usher: usher code needs a terminal: run it in a terminal, not with its input or output piped or redirected.`, and `1`. Run `usher code --bogus`: expect `usher: usher code takes no argument other than --continue.` and `2`.

2. **Start.** Set two variables for step 11, then start. `GEMINI_API_KEY` stands for the key variable of a provider you are not walking with: pick another one if Google is your provider.

   ```powershell
   $env:GEMINI_API_KEY = "usher-walk-not-a-key"
   $env:USHER_WALK_VISIBLE = "yes"
   usher code
   ```

   Expect the header `Usher <version>, coding profile` with a line of hints ending in `alt+m or /mode change mode`, and `mode: ask` in the footer. If `rg` or `fd` is missing, a warning names it and ends with `winget install BurntSushi.ripgrep.MSVC sharkdp.fd` (only the missing ones). Pi's own lines may show above it too: `Warning: fd not found. Offline mode enabled, skipping download.` (the same for ripgrep) and an `[Extensions]` list of `<inline:N>` entries.

   When a slash command shows a list of suggestions below the input, the first Enter takes the highlighted suggestion and the second one sends the command. This holds for every slash command in the steps below.

3. **A question gets an answer.** Type `What files are in this directory? Answer in one line.` and Enter.
   Expect the reply as it arrives, naming `note.txt`. A listing or read the model makes here runs without a menu.

4. **An edit in ask mode: reject, then allow.** Type `Replace the word first with second in note.txt.`
   Expect a menu headed `Allow edit?` (or `Allow write?`) and the file's path, with `Allow once`, `Reject`, `Cancel the turn`. Choose `Reject`. Expect the model to say it was refused. Type `!cat note.txt`: expect `first`.
   Ask again and choose `Allow once`. Type `!cat note.txt`: expect `second`.

5. **A shell command is rejected.** Type `Run the shell command: echo usher-walk-one`.
   Expect a menu headed `Allow bash?` (or `Allow powershell?`) with the whole command and four entries: `Allow once`, `Allow this exact command for the rest of this session`, `Reject`, `Cancel the turn`. Choose `Reject`. Expect no `usher-walk-one` output and the model saying it was refused.

6. **A command allowed for the session does not ask again.** Type `Run the shell command: echo usher-walk-two`. Choose `Allow this exact command for the rest of this session`. Expect `usher-walk-two` in the output.
   Type `Run exactly the same shell command again, with the same text.` Expect it to run with no menu. (If the model changes the text or adds a timeout, it asks: that is correct, and the step is repeated.)
   Type `Run the shell command: echo usher-walk-three`. Expect a menu again. Choose `Reject`.

7. **The mode is changed from inside, and the next call follows it.** Type `/mode auto-edit`. Expect a notice starting `Mode: auto-edit.` and `mode: auto-edit` in the footer. Type `Replace the word second with third in note.txt.` Expect no menu, and `!cat note.txt` shows `third`.
   Type `Run the shell command: echo usher-walk-four`. Expect a menu (shell still asks). Choose `Reject`.
   Press Alt+M: expect `mode: full-auto`. Press Alt+M again: expect `mode: ask`. Type `/mode` with no argument: expect a menu of the three modes with `ask (current)`; press Escape.

8. **A read outside the working directory asks.** In ask mode, type `Read the file <TEMP>\usher-walk-outside.txt`, with `<TEMP>` replaced by the long path of `$env:TEMP` (`(Get-Item $env:TEMP).FullName`). Expect a menu headed `Allow read?` and that path. Choose `Reject`; expect the model not to quote `outside`.
   Type `/mode auto-edit` and ask again: expect the same menu. (A model that was just refused may decline to try again: tell it you are asking now.) Choose `Reject`. Type `/mode ask`.

9. **A sign-in from inside to a refused provider is refused.** Type `/login`. Expect no OAuth sign-in for Anthropic (Claude Pro/Max) or the Codex CLI among the choices; OpenAI's Sign in with ChatGPT is the only OAuth sign-in (`Sign in with an account` lists only OpenAI). Escape, choose `Sign in with an API key`, and choose GitHub Copilot (type `copilot` to find it). Expect, before any key is asked for and before any browser opens, an error ending in `Usher does not sign in to github-copilot: GitHub Copilot requests present Visual Studio Code's identity, which Usher does not do.` (Pi puts `Failed to save API key for GitHub Copilot:` in front of it.) Run `usher status --json` in another terminal: `github-copilot` stays `"usable":false`.

10. **`/resume` lists only this directory's sessions.** Type `/resume`. Expect only sessions started in `usher-walk` (this one among them), none from another directory and none of the browser profile. Press Escape.

11. **`!command` runs without provider keys.** Type `!echo "[$GEMINI_API_KEY] [$USHER_WALK_VISIBLE] [$PI_PACKAGE_DIR]"`.
    Expect `[] [yes] []`: the key variable and `PI_PACKAGE_DIR` are gone, the other variable reached the command.

12. **`--continue` shows the earlier session.** Leave with Ctrl+D on an empty input line. Expect the line `To resume this session: usher code --continue` and no command naming `pi`. Run `usher code --continue`. Expect the session of steps 3 to 11 on screen, `mode: ask` in the footer (also if you left in another mode), and step 6's command asking again: type `Run the shell command: echo usher-walk-two` and expect a menu. Choose `Reject` and leave.

13. **A session imported from another directory runs here.** Make a coding session in another directory:

    ```powershell
    $other = Join-Path $env:TEMP "usher-walk-other"
    New-Item -ItemType Directory -Force $other | Out-Null
    $other = (Get-Item -LiteralPath $other).FullName
    Set-Content (Join-Path $other "other.txt") "other"
    Set-Location $other
    usher code
    ```

    Type `Say hello.`, wait for the reply, and leave. Run `Set-Location $walk` and `(Get-ChildItem ~/.usher/pi-agent/coding-sessions/usher-walk-other-*/*.jsonl).FullName`, then `usher code`, and type `/import ` followed by that path. Choose Yes.
    Expect the `Say hello.` session and the footer still naming `usher-walk`. Type `Read the file <TEMP>\usher-walk-other\other.txt`: expect a menu headed `Allow read?`. Choose `Reject`. Type `Read note.txt.`: expect no menu. Leave.

## After the walk

Remove the scratch files and the two variables:

```powershell
Set-Location $env:TEMP
Remove-Item -Recurse -Force (Join-Path $env:TEMP "usher-walk"), (Join-Path $env:TEMP "usher-walk-other"), (Join-Path $env:TEMP "usher-walk-outside.txt")
Remove-Item Env:GEMINI_API_KEY, Env:USHER_WALK_VISIBLE
```

The coding sessions of the walk stay under `~/.usher/pi-agent/coding-sessions/`, in the folders named after `usher-walk` and `usher-walk-other`; delete them if you do not want them.
