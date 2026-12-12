# omp-agents

One screen for all your [omp](https://github.com/can1357/oh-my-pi) chats. Start chats in any repo, leave them running in the background, see which ones are working or waiting on you, and jump into any of them with one key.

It does for omp what `claude agents` does for Claude Code, without tmux.

> **Early.** This is the first slice: the list, background chats, opening and leaving them, and live status. Tested on Linux and WSL2. See [What it doesn't do yet](#what-it-doesnt-do-yet).

```
 omp-agents  3 running · 3 chats  ·  1 needs you

 1  ▲ api-server    needs you    12s  Allow bash: pnpm test  ~/code/api-server
 2  ● web           working       0s  Fix the login redirect  ~/code/web
 3  ✓ docs          done          2m  Rewrite the install page  ~/code/docs
```

## Install

Needs [Bun](https://bun.sh) 1.4.2 or newer, and omp.

```sh
git clone https://github.com/StartupBros-com/omp-agents
cd omp-agents
bun install
bun link        # puts `omp-agents` on your PATH
```

## Use

```sh
omp-agents                      # open the list
omp-agents @api "add a health check"   # start a chat in a repo, in the background
omp-agents new [path] [message] # start a chat in a folder (default: here)
omp-agents attach 2             # open chat 2 directly
omp-agents ls                   # print the chats (--json for scripts)
omp-agents kill 2               # end chat 2
omp-agents stop                 # end every chat and stop the background service
```

**In the list,** just type, as in Claude Code's agent view. A message and Enter start a chat that works in the background while the list stays up. Begin with `@repo` to run it in one of your repos (Tab, or ↑↓ then Tab, picks from the matches) or with a path (`.`, `~/code/app`). `@repo` or a path with no message opens the new chat straight away. With nothing typed, Enter opens the highlighted chat.

| Key | Does |
|---|---|
| ↑ ↓, PgUp PgDn | move the highlight, whether or not something is typed |
| Home End | first or last chat |
| Enter | start a chat from the prompt; with nothing typed, open the highlighted chat |
| → | open the highlighted chat (with nothing typed) |
| Alt+1 … Alt+9 | open chat N |
| Tab | take the highlighted `@repo` suggestion |
| Ctrl+X | end the highlighted chat: twice within 2 s for a running chat, once to clear an ended one |
| Esc | clear the prompt |
| Ctrl+C | clear the prompt; on an empty prompt, quit the list (your chats keep running) |

← → Ctrl+A Ctrl+E Ctrl+U Ctrl+K Ctrl+W and Delete edit the prompt. A message for the current folder needs at least 4 characters, so a stray key and Enter start nothing, and pasted text goes into the prompt whole, its line breaks turned into spaces.

**Inside a chat:** everything you type goes to omp, except:

| Key | Does |
|---|---|
| ← on an empty prompt | back to the list |
| Alt+0 or Ctrl+\\ | back to the list, from anywhere in omp |
| Alt+1 … Alt+9 | switch to chat N |

omp binds none of the Alt and Ctrl keys here. ← is omp's own key, so omp-agents loads a small omp extension into each chat it starts to tell it when ← lands on an empty prompt (see [Settings](#settings)). ← still moves the cursor when the prompt holds text, and does what omp does in its menus and dialogs. In these chats ← ← no longer opens omp's Agent Hub, because the first ← leaves; Alt+A and `/hub` still open it. A chat started with a first message runs in the background and the list stays up; a chat started without one opens straight away.

**Status** comes from omp itself. omp reports its run state over the [OSC 7501 program-status protocol](https://mitchellh.com/writing/program-status-osc7501) by default, and the list shows it as it changes:

| Mark | Means |
|---|---|
| ● working | omp is running a turn |
| ▲ needs you | omp is waiting for an approval or an answer; the line says what for |
| ✓ done | omp finished a turn you haven't looked at yet |
| ○ idle | at the prompt |
| ! error | the turn failed; the line says why |
| ✕ ended | the chat's process exited |

A program that doesn't send these reports shows as working while it is drawing output, else idle.

## Settings

`~/.config/omp-agents/config.json`:

```json
{
  "command": ["omp"],
  "projects": ["~/code"]
}
```

- `command`: what to run for each chat. Point it at a wrapper script if you launch omp through one. `OMP_AGENTS_COMMAND` overrides it for one run.
- `projects`: folders whose immediate subfolders are git repos, for `@repo`. With none set, `@repo` looks in the current folder.
- `extensionFlag`: how `command` loads omp-agents' omp extension, which makes ← on an empty prompt go back to the list. Unset, a `command` that runs `omp` itself gets `-e`, and any other command gets nothing, since a launcher may already pass `--trusted-extension` and omp refuses to mix the two. Set `"--trusted-extension"` for such a launcher (it must pass extra arguments on to omp), `"-e"` for one that doesn't, or `false` to leave ← to omp.

## How it works

A small background service (started on first use, over a private Unix socket) runs each chat in its own pseudo-terminal, using Bun's built-in terminal support. No tmux, no native modules.

- **Opening a chat** relays bytes straight between your terminal and omp. The service puts your terminal into the modes the chat switched on (bracketed paste, keyboard protocols, mouse), then resizes the chat to your window and makes omp redraw itself, history included.
- **Leaving** puts your terminal back the way it was. The leave and switch keys are caught before they reach omp, in every keyboard encoding (legacy, kitty, modifyOtherKeys, win32-input-mode).
- **← to leave** comes from omp. An extension can't ask omp which view has focus, and omp reads ← on an empty prompt before an extension's key handler would, so the extension ([`extension/omp-agents.ts`](extension/omp-agents.ts)) puts F20, a key omp binds to nothing, in front of each ←. Only the prompt receives that F20, and only while it has focus; when the prompt is empty and the main chat is showing, the extension writes a private escape string to the terminal. The window takes it out of the chat's output and leaves the chat. The ← itself always goes on to omp.
- **Background chats** keep running when you close the window. omp asks its terminal questions at startup (colours, keyboard support); when no window is open, the service answers with the replies your real terminal gave the last time the list started, and stays silent on anything your terminal didn't answer.
- **Status** is read from omp's OSC 7501 reports in the chat's output stream.

## What it doesn't do yet

- **Worktrees.** `@repo` starts the chat in the repo's folder. Starting each chat in its own git worktree is the next slice.
- **Surviving a reboot.** Chats run as long as the service does. After a restart, resume a chat in omp (`omp -c`).
- **Chats started outside omp-agents** don't appear in the list.
- **macOS and native Windows** are untested.
- **pi** (omp's upstream) is untested.

## Similar tools

Several tools already manage omp chats, and they may suit you better:

- [ccmux](https://github.com/epilande/ccmux), [cogitator](https://github.com/guilhermehto/cogitator) and [workmux](https://github.com/raine/workmux) run agents in tmux (workmux also in zellij) and cover lists, status, worktrees and persistence.
- [herdr](https://github.com/herdrdev/herdr) has its own persistent server and works with many agents.
- omp itself has an Agent Hub (`/hub`) for the subagents of the session you are in.

omp-agents is for people who want one list of chats in their own terminal, without tmux.

## Development

```sh
bun install
bun test             # real pseudo-terminals, no mocks
bunx tsc --noEmit
```

`OMP_AGENTS_HOME=<dir>` gives a run its own socket, state and settings, which is how the tests stay apart from your real chats. `OMP_AGENTS_KEYLOG=<file>` logs every key the list receives, in hex, for debugging key encodings.

## License

MIT
