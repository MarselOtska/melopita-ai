<img src="docs/logo/melopita.svg" width="86" alt="">

# Melopita

**Watch an agent edit your code, then review the changes by prompt.**

When you ask Codex or Claude Code to change a calculation, you might get edits in three files. Melopita replays the edits in VS Code and keeps the prompt with its changes so you can check the calculation and its tests together.

[**Download Melopita**](https://github.com/MarselOtska/melopita-ai/releases/latest) · [Try the simulated replay](https://marselotska.github.io/melopita-ai/) · [Architecture and tradeoffs](ARCHITECTURE.md) · [Security](SECURITY.md)

Melopita takes its name from the Greek honey pie, μελόπιτα.

[![Melopita’s interactive replay showing a sample change to a cart total](docs/screenshots/replay.png)](https://marselotska.github.io/melopita-ai/)

## Quick start

1. [Download the VSIX](https://github.com/MarselOtska/melopita-ai/releases/latest). Choose **darwin-arm64** for Apple silicon Macs or **universal** for other platforms.
2. In VS Code, open the Command Palette, choose **Extensions: Install from VSIX…** and select the file.
3. On Apple silicon, use the bundled CLI setup in Melopita. For the universal package, install stable Rust and run `cargo install --locked --git https://github.com/MarselOtska/melopita-ai --tag v0.1.28`.
4. Run `melopita init` if setup hasn’t already done so. Select the agents you want to follow, then start a new session in a trusted workspace.

![Melopita CLI command guide showing agent setup and workspace commands](docs/screenshots/commands.png)

### Build from source

Review the [agent preferences](#agent-preferences) before running setup. It changes user-level agent configuration and can affect other workspaces. Avoid enabling two replay integrations for the same agent.

Install Git, a current stable Rust toolchain with Cargo, Node.js 22 or later
with npm, and VS Code with the `code` command on your PATH. On Windows,
building the CLI requires the MSVC C++ build tools and the Windows SDK.

```powershell
git clone https://github.com/MarselOtska/melopita-ai.git
cd melopita-ai
cargo install --locked --path .
cd vscode
npm ci
npx --yes @vscode/vsce@4.1.1 package --no-dependencies --out melopita.vsix
code --install-extension ./melopita.vsix
cd ..
melopita init
```

Local VSIX packages and debug CLI builds carry a **Test** badge. To name a
test, set `MELOPITA_BUILD` before compiling either component, for example
`$env:MELOPITA_BUILD = "Auto timing"` in PowerShell or `export MELOPITA_BUILD="Auto timing"` in a POSIX shell.

Open a trusted workspace in VS Code. Start a fresh agent session, ask for a small edit and open **Last AI Changes** to review it. Run `melopita status` if nothing appears.

## What's in the repository

- **`melopita`**: a small Rust binary (`src/`) that agent hooks invoke and that the
  editor runs as a listener. It also hosts standalone terminal sessions.
- **Melopita**: a VS Code extension (`vscode/`) that replays the edits
  and groups them per prompt.

## How the two halves talk

```
agent hook ──▶ melopita hook ──▶ TCP (127.0.0.1) ──▶ melopita listen ──▶ stdout ──▶ extension
```

1. The extension spawns `melopita listen` once per workspace folder. The listener
   binds an ephemeral loopback port and writes `{port, key}` to
   `~/.melopita/listeners/<sha256 of the folder>.json`.
2. A user hook installed by `melopita init` runs
   `melopita hook --agent <name> --editor`. It reads the tool event from stdin,
   normalises it, walks up from `cwd` to find the registry entry of an ancestor
   folder, and connects. Claude Code sends no turn id, so for edits the hook
   takes the `promptId` of the last row of the session transcript instead.
3. Both sides prove they hold the key with an HMAC-SHA256 challenge/response
   (`listener.rs`), so another local process cannot inject events.
4. The listener writes each accepted frame as one JSON line on its stdout; the
   extension reads those lines.

The channel is bidirectional. `melopita selection` sends
`{"kind":"selectionRequest"}`, the listener asks the editor over its stdin/stdout
pipe, and the reply (active file + selected ranges) comes back on the socket.

### Multi-root workspaces and other agents

Start the agent in any local folder of the trusted VS Code workspace. A single
session can preview and edit files in the other folders in that window. Melopita
checks the resolved path of each file, including the destination of a move.

For an agent with custom hooks, send one JSON event on stdin to
`melopita hook --agent example-ai --editor` per invocation. Use a stable identifier
of up to 64 lowercase ASCII letters, digits, dots, underscores or hyphens,
starting with a letter or digit. The agent appears in **Choose Agent to Follow**
after its first session event. For example, after a successful edit, send

```json
{
  "hook_event_name": "PostToolUse",
  "session_id": "session-1",
  "tool_use_id": "edit-1",
  "cwd": "/work/frontend",
  "tool_name": "Edit",
  "tool_input": { "file_path": "../backend/example.txt" },
  "tool_response": { "before": "old\n", "text": "new\n" }
}
```

Replace `cwd` with the agent's absolute working directory. Send the full file
contents before and after the edit. Melopita also accepts `Read` with `file_path`,
`Edit` and `Write` with structured patches, and `apply_patch` with the patch in
`tool_input.command`. For CLI previews, set `MELOPITA_AGENT` and `MELOPITA_SESSION_ID`
in the agent process before calling `melopita read` or `melopita preview`.

### Terminal commands

`melopita run 'cargo test'` uses the VS Code terminal when the workspace listener
is available. On Windows it opens Windows Terminal when there is no listener.
On macOS, the extension uses `/bin/zsh`. On Linux it looks for Bash, then zsh,
then PowerShell. Minimal Alpine containers need the `bash` package for
agent terminals. File replay and the CLI work without Bash. Windows uses PowerShell.
Codex tabs have a blue icon and Claude Code tabs an orange one. Each tab starts in the
workspace root and retains its own shell state. The CLI detects the calling
agent from its environment. Pass `--agent codex` or `--agent claude-code` to
choose explicitly. Commands without a detected agent use the **Agent** tab.

Commands an agent runs one after another share its first tab and the shell
state there. A command that arrives while that tab is busy opens the next tab,
for example **Codex PowerShell 2**, up to `melopita.agentTerminals` tabs per agent
(3 by default). Further commands wait in line, and `melopita run` reports the
position on stderr. A command typed in an agent tab also keeps the tab busy.

Melopita keeps the first tab and any tab where you run a command yourself.
An extra tab closes when all the Codex or Claude Code sessions known to have
used it have ended, provided every command had a session ID. Ending a turn
doesn't end a session. Otherwise an idle extra tab closes after 5 minutes,
including for Gemini and clients without session IDs. The timer starts again
after each command. A selected VS Code tab waits until you switch away.
Set `melopita.terminalIdleMinutes` to an integer of at least 3 or to `null` to
disable automatic closure.

Before closing an extra tab, even at session end, Melopita checks for child
processes and unfinished PowerShell jobs. On Linux and macOS it also checks
for other processes on the same terminal. If a check fails or finds activity,
Melopita keeps the tab open and retries after the configured interval. Closing a
tab discards its shell state. Use `null` if you need to preserve that state
or rely on detached work that can no longer be traced to the shell.

The terminal uses VS Code shell integration. Melopita zsh tabs load your shell
configuration and skip Oh My Posh prompt hooks so VS Code can report when
a command finishes. Other terminals keep their usual prompt. On macOS and Linux,
`melopita run --agent codex "sh -c 'exit 7'"` returns 7. On Windows the prompt
reports the native program's PowerShell `$LASTEXITCODE`. For example,
`melopita run --agent codex 'cmd.exe /d /c exit 7'` returns 7 to the caller on
Windows. A successful command returns 0. Press Ctrl+C in the tab to interrupt.

### Install the CLI on Windows

Run `MELOPITA-Setup-<version>-windows-x64.exe` once for your Windows account.
The installer places `melopita.exe` in `%USERPROFILE%\.cargo\bin` (or
`%CARGO_HOME%\bin`) and adds that directory to your user PATH. Open a new
terminal in any folder and run `melopita --version`. The installer includes the CLI
and works without Rust. Pass `/quiet` for unattended installation.

To build the installer from source on Windows, run
`./installer/build-windows.ps1`. The resulting executable is in `target/`.

To prepare a clean recording, run `pwsh -File ./installer/remove-windows.ps1`
from this directory to preview the installed CLI, packaged skills and global
Melopita hook entries. Close VS Code and Melopita terminals, then add `-Apply` to
remove the listed items. The script saves the original settings next to each
edited JSON file and keeps unrelated hooks, customized skills and the shared
Cargo bin directory.

### Agent preferences

Use the CLI to pause or resume either watch for your user account, across
all workspaces. Both are enabled by default.

```powershell
melopita watch terminal off
melopita watch vscode off
melopita status
melopita watch terminal on
melopita watch vscode on
```

With terminal watch off, `melopita run` executes each command in a fresh local
shell in the caller's directory. It streams output directly and returns the
exit code. Shell variables and directory changes last for that command.
With VS Code watch off, the extension pauses previews, replay and automatic
change recording in open windows. Existing groups remain available. Turning
the watch back on resumes the workspace's selected Follow mode. The terminal
and selection bridge remain available independently. `melopita status` shows
the two user settings and the current workspace's bridge connection.
For Gemini CLI, it reports whether the user settings file exists and how many
Melopita hooks are active, without creating or changing the file. The CLI respects
`GEMINI_CLI_HOME`.

Run `melopita init` in a terminal. It looks for Claude Code, Codex and Antigravity
Desktop, and reports Antigravity IDE separately. For a missing agent, enter its executable or bin folder,
or press Enter to skip it. Use ↑/↓ to move, Space to toggle an agent or
**All detected agents**, and Enter to confirm. Esc cancels the selection.
For unattended setup use `melopita init --all` to select all detected agents.
Open a new session in each selected agent. For Claude Code and Codex, setup
installs the `melopita-ide` skill and merges Melopita's edit and session hooks into
`~/.claude/settings.json` and `~/.codex/hooks.json`. The CLI respects
`CLAUDE_CONFIG_DIR` and `CODEX_HOME`. In Codex, review the new hooks using
`/hooks` or **Settings > Hooks**. To configure only one agent, run
`melopita setup --agent claude-code` or `melopita setup --agent codex`.
Run `melopita status` in a project to check the VS Code connection, user hook
configuration and installed skill for both agents. For configured global Codex
hooks, **Hook trust** reports whether Codex has approved the Melopita hooks for
the current folder. If it shows **Approval required** or **Disabled**, open
`/hooks` or **Settings > Hooks** in Codex and review the Melopita commands.
**Unable to verify** means Codex did not return a conclusive result. Check
the same menu manually.

**Update available** means
`melopita init` can upgrade a recognized older copy of the skill. **Locally modified**
means the contents differ from known releases. Setup preserves these files for
manual review. Run `melopita init` to migrate packaged copies of `melopita-ai` or
`melopita-workspace` to `melopita-ide`. Setup keeps linked folders and folders with
extra files.
Use `melopita --help` for the command guide or `melopita <command> --help` for syntax.
The installed skill asks which editor you use, whether to prefer its integrated
terminal or Windows Terminal, and whether to select the shell automatically.
Agents using the skill share your answers in `~/.melopita/preferences.json`.
Ask the agent to change a default at any time. A one-off terminal request
applies to that command. VS Code supports file previews and the integrated
terminal. Antigravity Desktop lists changed files in a local MCP App. Windows Terminal works independently of the editor.

### Antigravity Desktop

Select **Antigravity Desktop** in `melopita init`, or run
`melopita setup --agent antigravity`. Setup configures the MCP server and Gemini
file hooks under `~/.gemini/config`. Existing workspace arguments and hooks
are preserved on repeated runs. Antigravity IDE is optional when using VS Code.
Run `melopita status` to check the applications, editor connections, MCP server and hooks.

For manual setup, add this entry to the existing `mcpServers` object in
`mcp_config.json`, using the absolute path to the executable:

```json
"melopita-ai": {
  "command": "C:\\Users\\you\\.cargo\\bin\\melopita.exe",
  "args": ["antigravity"]
}
```

Open **Last AI Changes** in the Antigravity Desktop sidebar. Use **Project**
to follow one of the ten most recent local projects. The panel initially
selects the most recent, using the project's last conversation time or its
configuration file's modification time when it has no conversation history.
An existing workspace argument still works as a fallback. Leave the panel
visible while the agent works. If the panel is missing, open **Plugins →
Installed → MCP Servers** and check the status of `melopita-ai`. An
“Access is denied” message at this step means the app could not start the
configured executable. Check its path and the matching Windows security event.

Select Antigravity Desktop in the agent skill, or set
`MELOPITA_EDITOR=antigravity` for a single CLI invocation.
Use the editor icons in a group header to open all its files in Antigravity IDE
or VS Code. Expand the group to open individual files using the same icons on
each row. Reads and pending edits stay out of the list.
The panel also detects changes to UTF-8 files up to 256 KiB announced by `melopita preview`.

If setting up the hooks manually, add the `melopita-ai` entry from
[`antigravity-hooks.json`](docs/antigravity-hooks.json) to
`~/.gemini/config/hooks.json`. Make sure Antigravity can find `melopita` on PATH.
Select Gemini's project in **Last AI Changes**. Successful `edit_file` and
`write_file` changes are grouped by conversation. A successful `read_file`
opens an editor preview and highlights the requested lines when provided.
To follow reads and typing, open the
project in an IDE with the Melopita extension and select **Auto**
or **Gemini** in the follow menu. A request from Antigravity Desktop prefers
Antigravity IDE. Codex and Claude Code prefer VS Code. When only one IDE has
the project open it receives the replay. Automatic replay never launches an IDE.
Edits made through Gemini shell commands do not emit these hooks.

### Standalone Windows Terminal

Install Windows Terminal and make sure `wt.exe` is on PATH. The CLI opens a
named window for the project and reuses a tab for each agent and shell. The tab
shows the command and its full output live. Commands share a working directory,
variables and environment within that tab. Type a line in an idle tab to run it
in the same session. Codex tabs are blue and Claude Code tabs are orange.

Commands run one after another use the first tab. While it is busy, a parallel
command opens the next one, for example **Codex PowerShell 7 (2)**, up to
`agentTerminals` tabs per agent and shell (3 by default, at most 8). Set it in
`~/.melopita/preferences.json`, for example `{"agentTerminals": 2}`. Beyond the
limit `melopita run` waits for a free tab and says so on stderr.

Windows Terminal uses the idle timeout because standalone tabs don't receive
session-end events. The first tab and tabs used manually stay open. Set
`terminalIdleMinutes` in `~/.melopita/preferences.json` to change the 5-minute
timeout (minimum 3) or use `null` to disable it. Extra tabs check this
preference on startup, after commands and before closing. Active child
processes, unfinished PowerShell jobs and inconclusive checks postpone
closure by another full interval.

```powershell
melopita run --standalone 'cargo test'
melopita run --agent codex --shell pwsh '$PSVersionTable.PSVersion'
melopita run --agent claude-code --shell powershell '$PSVersionTable.PSVersion'
melopita run --shell cmd 'echo ready & exit /b 7'
```

`--shell` selects a standalone tab even when VS Code is open. The default is
PowerShell 7 (`pwsh`) when available, then Windows PowerShell 5.1
(`powershell`). An unquoted batch filename ending in `.cmd` or `.bat` at the
start of a command selects cmd. Use `--shell cmd` for cmd built-ins or batch
paths containing spaces.
The CLI returns the shell's exit code. The standalone host captures stdout
and stderr together. Programs that require a full-screen interactive console
may behave differently with their output redirected.

### Optional RTK output filtering

We recommend RTK (Rust Token Killer) for agents to reduce token usage.
When it is on PATH, invoke the CLI as `rtk proxy melopita`, for example
`rtk proxy melopita run --standalone 'cargo test'`. The proxy preserves the
CLI's exit code. The CLI sends a copy of recognized command output, such as
`cargo test` or `git diff`, through `rtk pipe` after completion. The visible
tab always shows the original command and output. Both terminal backends use
the same filter, and the command runs once.

Without RTK, invoke `melopita` directly. It streams the full output. Unrecognized
commands, compound commands and output over 1 MiB also pass through in full.
If filtering fails or yields no shorter result, the CLI returns the captured
output. Pass `--raw` for an immediate, unfiltered stream, including when
another program consumes the output.

### Commands

| Command | Purpose |
| --- | --- |
| `melopita watch terminal\|vscode on\|off` | Set either watch for the current user. |
| `melopita status` | Show watch settings, the workspace connection and agent setup. |
| `melopita agents --json` | List detected agent applications without changing their setup. |
| `melopita hooks --agent claude-code\|gemini\|antigravity --json` | Check user-level Melopita hooks and the available action. After review, append `--enable REVISION` with the returned revision to apply that action. |
| `melopita listen` | Serve the current folder until stdin closes (run by the extension). |
| `melopita hook [--agent NAME] [--editor]` | Forward one tool event read from stdin. |
| `melopita hook --agent antigravity` | Send a native Gemini file event to Last AI Changes. |
| `melopita hook --agent gemini --native` | Forward a Gemini CLI file event from standard input. |
| `melopita read FILE [FIRST LAST]` | Print numbered lines **and** open/highlight them in the editor. |
| `melopita preview FILE [FIRST LAST]` | Show a file in the editor before an edit touches it. |
| `melopita selection` | Print the current VS Code selection as JSON. |
| `melopita run [--agent codex\|claude-code] [--standalone] [--shell pwsh\|powershell\|cmd] [--raw] 'COMMAND'` | Execute a command in the agent tab, or locally when terminal watch is off, and return its exit code. |
| `melopita map [ROOT] [--format json\|mermaid] [--view all\|architecture\|data\|pages] [--out FILE]` | Print the project structure: modules, database, pages, routes. |
| `melopita map diff OLD.json NEW.json [--format text\|json]` | Compare two structure snapshots. |

### Project map

`melopita map` builds a structural view of a project without any AI: the modules
and their dependencies, the database schema, the pages and the links between
them, the HTTP routes and the client calls that reach them. Each snapshot is
deterministic, so `melopita map diff` reports what a change did to the structure,
for example a new table, a renamed column, a removed route or a page that now
queries the database directly.

```powershell
melopita map --out before.json
# … the agent works …
melopita map --out after.json
melopita map diff before.json after.json
melopita map --format mermaid > MAP.md
```

| Source | What it provides |
| --- | --- |
| codegraph (`.codegraph/codegraph.db`, read-only) | Routes and their handlers. Files changed since the last index are detected by hash and read by melopita's scanners instead. |
| `schema.prisma` | Tables, columns, enums and relations. |
| SQL migrations (`migrations/`, `schema.sql`) | The schema when there is no Prisma, and column renames as evidence for diffs. |
| Next.js `app/` and `pages/` | Pages, layouts and the links between them (`href`, `router.push`, `redirect`). |
| NestJS controllers, Next.js route handlers | Routes, when no index covers the file. |
| `fetch` calls | Client requests, matched to routes. |

A module is a package plus the first folder below it (`src/` skipped), such
as `api/cart`. The findings so far are `layer-violation` (a package that
serves pages imports a database client) and `orphan-page` (no link leads to
the page). graphify and codebase-memory are not read yet.

In VS Code, each change group in **Last AI Changes** gets a **Structure** node with
what its prompt did to the project, for example `+1 page, new layer-violation`.
A group with a new high-severity finding shows a warning icon. The extension
takes a snapshot when the folder opens and another once an agent's edits have
been quiet for two seconds, then compares the group's first and last
snapshots. `melopita map` runs in the editor, never in the agent: the hook prints
nothing and no snapshot enters the agent's context, so it costs no tokens.
When two agents edit at the same time their changes cannot be told apart, and
the node says so. A file saved by the user moves the baseline, so the next
group is not blamed for it. Snapshots live in the extension's workspace
storage, one file per distinct structure, and are deleted with their groups.
Turn it off with `melopita.structureSnapshots`. An `melopita` build without `map`
disables it with a note in the Melopita output channel.

**Melopita: Show Project Map** (the hierarchy icon in the **Last AI Changes** view) opens
the map in a panel with four views: **Architecture** (modules grouped by
package, the database, HTTP calls between packages), **Data** (tables,
columns, relations and enums), **Pages** (the links between pages, the
layout navigation, pages nothing links to) and **API** (routes with the
client modules that call them, and routes no client calls). Pick a prompt in
the selector to see what it changed: added in green, changed in yellow,
removed in red and dashed, kept in place so the layout does not shift. While
an agent edits a file, the module, page, routes or table that contain it
pulse in the agent's color. Click a node to open its file; drag to pan,
scroll to zoom. The layout is computed by the extension (`map-layout.ts`) and
is deterministic, the webview only draws it.

## Inside the extension (`vscode/src/`)

| File | Role |
| --- | --- |
| `extension.ts` | Activation, listener process, event routing, decorations, the `reveal` pipeline. |
| `follow.ts` | What to follow: bounded activity per session and subagent, the Auto lock and the status count. Pure, unit-tested. |
| `patch.ts` | Turns Claude `structuredPatch`, Codex `*** Begin Patch` and Codex Desktop unified diffs into `FileChange` → `LineEdit[]`, resolved against the file on disk. |
| `replay.ts` | Reconstructs the *pre-edit* text from the final text plus the edits, then yields it back character by character; deleted whole lines are selected, then removed at once. Pure, fully unit-tested. |
| `playback.ts` | Drives the replay in a read-only virtual document (`melopita-playback:` scheme), with a caret tagged with the agent name and the speed/pause/skip status-bar buttons. |
| `groups.ts` | The **Last AI Changes** tree view: every edit is recorded under `session/turn`, so one prompt becomes one group of files. Also the quick-pick browser, the agent filter and *Collect Open Tabs*. |
| `map-layout.ts` | Positions the map views from one snapshot, or the union of two with each element marked added, changed, removed or same. Pure and deterministic, unit-tested. |
| `map-panel.ts` | The **Melopita Map** webview panel: view, prompt and folder selection, live activity. `media/map.js` draws the scene as SVG. |
| `structure.ts` | Structure snapshots around agent edits (`melopita map`, debounced, one at a time) and the per-group structural diff shown under **Structure**. Pure scheduling logic, unit-tested with a fake runner. |
| `group-git.ts` | Records a per-file snapshot (repo, path, HEAD, sha256) and later looks for the commit whose contents match the whole group — that is where the `(a1b2c3d4)` badge on a group comes from. |
| `desktop.ts` | Codex **Desktop** has no hooks process, so changes are discovered by watching the filesystem and querying the Codex app server for the completed turn, which also supplies the prompt used as the group title. |
| `codex-client.ts` | Minimal JSON-lines client for `codex app-server --stdio`. |
| `playback-clock.ts` | Decides how much to type on each frame, from the text still to show in this edit and the queue, and how long the finish of a completed turn may take. Pure, unit-tested. |
| `codex-turns.ts`, `claude-turns.ts` | Tell whether the turn that made an edit has ended, from the Codex app server or the rows appended to the Claude Code transcript. Checked only while **Auto** plays. |
| `live.ts` | Shows an edit while Claude Code generates it: which old lines the incoming text replaces, how the pieces become steady typing and how several edits of one response build on each other. Pure, unit-tested. |
| `selection.ts` | Validates and serialises the active editor selection. |

### Reveal pipeline

In a trusted local folder, click **Melopita** in the status bar or run **Melopita:
Show Controls** to open the controls beside your code.
**Melopita: Choose Agent to Follow** still opens the searchable list.

- **Live** lets you choose who to **Follow** in this project, set **Typing speed**
  and open the project map. Select a session to follow it directly. The list
  keeps the three most recent sessions, active sessions and your selection
  visible. **Show all sessions** reveals the rest.
- **Agents** lists each detected app and its hook status. Choose **Set up
  agents** to start setup. Apps Melopita could not find are listed separately.
- **Settings** contains your preferences, a shortcut to Melopita's VS Code settings
  and **Versions & updates**.

To review one agent's work while following another, select the filter icon in
**Last AI Changes** and tick one or more agents. The view and **Melopita: Browse
Change Groups** then list only their groups. While a filter is active its icon is
filled and the selected agents appear next to the view title. The workspace
remembers the selection. Choose **All agents** to see the full history again,
including groups with no agent recorded.

Select the **TEST** badge or open **Settings → Versions & updates** to check
**Extension** and **CLI in use** for build badges and
short identifiers. **Bundled CLI** appears when the package includes a
different copy. Installing a VSIX leaves an existing global CLI in place.
If you replace that CLI while connected, check **Live listener** and reload
the window to start the new copy.

If you dismissed the first installation prompt, select **Install CLI Globally**
in **Settings**. **Check for Updates** compares your global CLI with the copy
in the installed extension, entirely offline. When that copy is newer,
select **Update CLI** and confirm the replacement. The universal VSIX has
no bundled CLI and offers **Check CLI** to verify a separate installation.

The panel disables built-in agents the CLI cannot find. It checks again
when you return to the editor, when a terminal command finishes and every
three seconds while visible. Installing an agent enables its option without
reloading VS Code. **Gemini** follows both Gemini CLI and Antigravity
Desktop. Each has its own entry under **Agents**.

When Codex is detected, **Agents → Codex** shows how many of
Melopita’s five hooks are enabled and trusted. Choose **Enable all** to turn
previously approved hooks back on. If a hook needs approval, review the
command and events before choosing **Trust & enable all**. **Set up Codex**
installs missing hooks and the `melopita-ide` skill.

If hook support is off for your entire Codex account, **Enable hooks for this account**
turns it on separately. This can also allow other trusted hooks to run.

For **Claude Code**, **Gemini CLI** and **Antigravity Desktop**, the panel
counts the events covered by Melopita in your user settings. Claude Code uses
six events and the plugin for live writing, Gemini CLI and Antigravity Desktop
three events each. One of them reports the end of a response. If you set up
hooks with an earlier version, update the CLI and add what is missing. Review the
command, then select **Set up hooks** to add missing hooks or **Enable all**
to restore disabled Melopita hooks. These buttons leave other skills, plugins and MCP
servers unchanged. For the Antigravity Desktop panel, run `melopita setup --agent antigravity`.

If Claude Code or Gemini CLI has disabled hooks globally, the panel offers
a separate switch that can also reactivate other tools’ hooks. Shared or
customized definitions may require manual review. Project settings and
managed policies can override user settings. Start a new agent session
after setup to pick up the changes.

Under **Settings**, set **Default agent** to **Auto**, a provider or
**Off** (the initial default). **Show live edits** and **Show terminal commands**
are independent, user-wide switches backed by `melopita watch`. Turning editor watch
off pauses previews without changing which agent you follow.

Your last choice under **Live → Follow** takes precedence, even if it matches
the current default. Select **Use default** from that menu to follow global changes again.
Sessions and subagents are specific to a workspace.

- **Auto** follows one active agent at a time and switches to another only
  after the followed one has been quiet for 10 s or has finished.
- An individual provider (including custom agents with recent sessions), or **Off**.
- A **session**, subagents included, labelled with its title, the last file
  it touched and when.
- When a session has subagents, its **main thread** or **one subagent** alone,
  labelled with the subagent type and its task (for example
  `Explore · Find the parser`).

The owl turns its head while Melopita checks the CLI and connects to the workspace.
The status bar then shows the selection, for example **Melopita (Auto)** or
**Melopita (Codex)**. Recent sessions are kept for a day across window reloads.
An unattributed preview appears only in **Auto** while no agent holds it.

#### Live writing with Claude Code

`melopita init` and **Set up hooks** install the `ide-live-use` Claude Code plugin in
`~/.claude/skills/ide-live-use/`. Setup renames an unmodified `melopita-live` copy
and leaves a customized copy in place without installing a second plugin.
New sessions load the plugin automatically. While the
model writes the arguments of an Edit or Write call, the plugin passes them to
the local Melopita CLI, and the editor types them about a quarter of a second
later. The frame is read-only: your file changes only when Claude Code applies
the edit, which then opens with the new lines highlighted. A refused, failed
or interrupted edit closes without leaving anything behind.

Turning **Follow** off closes the preview. If you follow the agent again before
it finishes, the preview catches up and continues. One you close yourself stays
closed until the edit is applied.

If you set up Claude Code with an earlier version of Melopita, a notification offers
to turn this on. It appears once, while you follow an agent in Auto. **Turn On**
updates the CLI if needed and adds the plugin and any missing Melopita hooks. Later,
use **Set up hooks** under **Agents**.

This needs **Typing speed** on **Auto** and a Claude Code version whose plugins
can read a response as it streams (tested with 2.1.345). Other Claude Code
versions and Manual speed use the replay after each edit.

The source is in `plugins/claude-code/`. Setup updates its own copy and leaves
one you have changed alone. Delete the folder to remove it.

#### Live previews with Codex

With **Auto** selected, Codex Desktop can send read-only drafts before
applying a patch. Update the CLI and extension, run `melopita setup --agent codex`
and use the **melopita-ide** skill in a new local chat. The skill asks Codex to
send each growing patch section to `melopita live` on standard input while composing
larger edits. Each preview is a snapshot of one file. This requires a client
that can retain patch text across tool calls. The agent chooses when to send
blocks. A normal patch without previews still uses Auto replay.

An app-server client that already receives `item/fileChange/patchUpdated`
can forward these JSON lines to `melopita live --events` in the thread's working
directory. Forward `item/completed` and `turn/completed` too, so that a patch
that fails, is declined or is interrupted closes its preview right away. Keep one
`melopita live --events` process open for the whole turn and write every line to it:
a separate process per line does not know which previews are open. This
experimental event depends on the server running the turn.
Melopita does not change server flags or attach to private Desktop connections.
Keep the regular Codex hooks enabled for confirmation. Melopita skips replay
only for matching drafts displayed in the editor. Unconfirmed drafts expire.

#### Typing speed

**Typing speed** controls the replay independently of the agent you follow.
Choose it in the Melopita panel, click the speed in the status bar during a replay,
or run **Melopita: Set Typing Speed**.

- **Auto** is the default. Its speed follows the amount of text still to
  show, queued files included: it starts large edits quickly and settles into
  natural typing, with short pauses at line breaks. An edit takes from about
  one to four seconds, usually less than the agent needs to write the next.
  At high speeds it reveals complete lines.
  When Codex reports that its response has ended, Auto immediately switches
  to the saved files. For other agents it finishes typing in under a second
  for one file and two at most in all. Any remaining files open at their final contents.
  The same happens when a session or subagent ends. For Claude Code, Auto
  reads the session transcript while a replay is running to notice an
  interruption, or the end of a session that started in another project. If you
  cancel Gemini CLI while a tool is running, a replay in progress can still
  play to its end.
- **Manual** lets you enter 1–500 characters per second. An existing numeric
  `melopita.charactersPerSecond` setting keeps its manual speed.

The default time limit per edit is 16 seconds in Auto and 6 seconds in Manual.
Set `melopita.maxSecondsPerEdit` to override it. Pausing stops the playback clock.
In Auto, a confirmed end still shows the result during a pause.
Edits that have waited at least 10 seconds open at the result.

Claude Code subagents run under their parent's session id. Their tool hooks
carry `agent_id` and `agent_type`, which `melopita hook` forwards with the task
description that Claude Code records in
`<session>/subagents/agent-<id>.meta.json`. A subagent's `melopita read` or
`melopita preview` finds its subagent by looking for the still unanswered call in
the transcripts written in the last two minutes, reading only their last
512 KiB.

Codex identifies each spawned agent by its thread ID. The extension combines
the hook's session and agent IDs with the same IDs from Desktop thread metadata
and shell previews (`CODEX_SESSION_ID` and `CODEX_THREAD_ID`). Desktop file
changes are attributed to the thread that recorded the edit. For tool hooks
without an agent ID, Melopita matches a known turn or verifies the transcript path
against the App Server. An unresolved event is visible when following the
whole session, the provider or all agents.

The user hooks cover new folders automatically. In projects with legacy
project-level Codex hooks, registering the same command at both scopes can
deliver an event twice. Keep one registration for each Melopita event.

Select code, right-click and open **Send to**. Choose a destination from the
submenu, or run **Melopita: Send to…** from the Command Palette. For a single
saved selection, the Codex and Claude Code extensions and Antigravity IDE can
add context directly to the chat in the editor.

For desktop apps, Melopita copies the file path, line and column ranges and
selected text to the clipboard. A brief notification confirms the copy.
Switch to your chat and paste when you're ready.

CLIs also use manual paste. For IDE commands, Melopita falls back to copying for
unsaved edits, multiple selections or an unavailable command. If several
integrated terminals run the chosen CLI, pick one to focus. Melopita never
submits a prompt.

`receiveHook` → tool format parsing → `reveal()`, which waits for the open
document to match what is on disk, resolves the changed line ranges, records the
group, plays the typing animation, then highlights the final ranges. Everything
is skipped while *follow* is off, while the user typed in the last 1.2 s, or when
the document is dirty — the extension never writes to a file.

## Development

Start with the [contribution guide](CONTRIBUTING.md) to create a branch,
record user-visible changes and open a pull request. Every change to `main`
goes through a PR, including maintainer changes. GitHub runs both test
suites on Linux, Windows and macOS (Apple Silicon and Intel) before merge.

```bash
cargo test --locked && cargo clippy --all-targets --locked
cd vscode && npm ci && npm test            # builds with tsc, then node --test
```

The extension checks `~/.cargo/bin` (or `$CARGO_HOME/bin`) first, then its
bundled CLI, then `PATH`. The setup command runs the installed CLI so hooks
keep working across extension updates.
