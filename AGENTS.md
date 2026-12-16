# Contributing to Melopita with an agent

Melopita lets people follow local coding agents in their editor. A Rust CLI
collects events and a VS Code extension presents them. Start with the
[quick start](README.md#quick-start) to see the workflow from the user's
perspective. This guide applies to the whole repository.

## Find the code for a change

| If the change affects… | Start here |
| --- | --- |
| CLI arguments, status or watch switches | `src/main.rs` dispatches commands. `src/watch.rs` owns the per-user watch markers. |
| Agent setup or hook installation | `src/setup.rs` and `src/setup/`. The installed agent skill comes from `skills/melopita-ide/SKILL.md`, embedded at compile time. |
| Live writing with Claude Code | `plugins/claude-code/` is the Claude Code plugin, embedded and installed by `src/setup/live.rs`. Test it with `claude plugin test plugins/claude-code` on Claude Code 2.1.345 or later. Versions without `$.process.open`, such as 2.1.332, fail every test with `"process.open" is not an event`. There the installed plugin only skips the live preview. It feeds `src/live.rs`, then `vscode/src/live.ts`. |
| Live previews with Codex | `src/codex_live.rs` forwards patch sections from the agent skill or app-server notifications to `vscode/src/codex-live.ts`. Confirmations use the usual hook and Desktop paths. |
| Hook events or editor communication | Follow an event from `src/hook.rs` through `src/listener.rs` to `vscode/src/extension.ts`. For selection requests also check `vscode/src/selection.ts`. |
| Edit grouping, replay or follow mode | In `vscode/src/`, start with `groups.ts`, `patch.ts`, `replay.ts`, `playback.ts` or `follow.ts`. VS Code commands and settings are declared in `vscode/package.json`. |
| A terminal command, its output or exit status | `src/terminal.rs`, `vscode/src/terminal.ts` and `vscode/shell/` cover the editor path. `src/standalone/` implements the Windows fallback. |
| Project maps | `src/map/` builds the model. `vscode/src/structure.ts`, `map-panel.ts`, `map-layout.ts` and `vscode/media/` turn snapshots into the editor view. |
| Antigravity Desktop or the Windows installer | `src/antigravity/` contains the panel implementation. `installer/` contains the Windows installer and its build script. |

## Contracts to check before editing

- **Listener protocol.** The CLI and extension communicate over authenticated
  loopback connections and a JSON-lines pipe. Preserve workspace routing, the
  HMAC handshake and one frame per line. Send diagnostics on stderr when a
  command uses stdout for protocol data. An installed CLI and extension can
  have different versions, so check existing consumers when changing a frame.
- **Watch settings.** Terminal watch and VS Code watch are independent. If the
  VS Code marker changes, update both its Rust writer and the reader in
  `vscode/src/watch.ts`. Exercise enabling, disabling and status, including
  a switch while the extension is already running.
- **Setup and local state.** Preserve existing Claude and Codex hooks and user
  preferences on repeated installs. Use temporary directories for tests that
  write configuration. `tests/setup.rs` shows how to isolate both agents.
- **Replay and selections.** Replay is rendered in a read-only virtual document.
  Keep the file on disk intact. For selection changes, check empty selections,
  unsaved documents and UTF-16 columns with the editor and CLI together.

## Run the checks that cover the change

The PR and release workflows use stable Rust and Node.js 22. Run Cargo commands at
the repository root and npm commands in `vscode/`.

| Change | Local check |
| --- | --- |
| Rust CLI | `cargo test --locked`. For a focused run, use an integration target such as `cargo test --locked --test watch` or `cargo test --locked --test setup`. Use `cargo clippy --all-targets --locked` for lint feedback. |
| VS Code extension | Run `npm ci`, then `npm test`. This compiles TypeScript and runs the Node tests. To iterate on one suite, run `npm run build` and then, for example, `node --test test/watch.test.cjs`. |
| Live previews | `cargo build --locked`, then `npm run test:host`. It opens a separate VS Code with temporary settings and simulated agents. Set `VSCODE_EXECUTABLE` outside macOS. |
| CLI/editor interaction | Run both suites and exercise the changed command with the extension connected to a trusted local workspace. Report which editor and operating system you used for the manual check. |
| Map extraction and diffs | `cargo test --locked --test map`. The tests create temporary projects. |

For packaging changes, see [Marketplace packages](README.md#marketplace-packages).
The Windows x64 VSIX includes the CLI and installer. The universal VSIX
relies on a separately installed CLI. Running the release workflow manually
tests and packages both. Pushing a matching version tag starts publication.

## Pull requests and releases

- Follow [the contribution guide](CONTRIBUTING.md). All changes to `main`,
  including maintainer changes, go through a pull request. Add an English
  **Unreleased** entry for user-visible changes in the same PR. For internal
  changes, explain why no entry is needed in the PR description.
- Prepare version and [changelog](vscode/CHANGELOG.md) updates in a release PR.
  Review all user-visible changes since the previous release, including any
  missing from **Unreleased**. Summarize them in English under the version
  from `vscode/package.json` and the release date (`## X.Y.Z - YYYY-MM-DD`).
  Keep an empty `## Unreleased` above the new entry and preserve older entries.
  After the checks pass and the PR merges, verify the merged commit on
  `main` includes the updated changelog before tagging that commit.

## Files and scope

- Keep changes in the requested checkout. Review existing edits before
  touching a file. Ask for explicit authorization before staging, committing,
  changing branches, pushing or publishing a release.
- Keep user-facing instructions in `README.md`, the Marketplace description
  in `vscode/README.md` and shareable documentation in `docs/`. Use relative
  paths or environment variables in examples so they work on another machine.
- Put unpublished plans, launch copy, investigation notes and scratch files in
  `docs/local/`. Create it as needed in a fresh checkout. Git ignores this
  directory by path. Markdown elsewhere can be versioned normally.
  Contributors and their AI assistants can use this folder to pick up work
  across sessions. A short note can record why a decision was made, which
  tests have already run and what question to investigate next. When resuming
  a task, check the note against the current code and working tree.
- Edit the Rust and TypeScript sources directly. Cargo output in `target/`,
  compiled JavaScript in `vscode/out/` and packages in `vscode/dist/` are
  generated locally. Keep credentials, personal paths and session data out of
  patches, examples and test fixtures.

## Editor previews in this project

Use RTK for shell tools whenever it is installed. The examples below assume
RTK is on PATH. If it is unavailable, drop the `rtk proxy` prefix and run
the same `melopita` command directly. RTK is recommended for token savings.

Read text files with `rtk proxy melopita read FILE FIRST LAST`. Line numbers are
one-based and inclusive. Omit both to read the entire file. Use `rg` to find
files and symbols.

Before editing an existing file with `apply_patch`, run
`rtk proxy melopita preview FILE FIRST LAST` in a preceding call. Use the current
lines you intend to change, or omit the range if it is uncertain. Preview each
existing file in a multi-file patch. If the CLI is unavailable, use the usual
file reading and editing tools.

When the user refers to the current VS Code selection (for example, “edit this”),
run `rtk proxy melopita selection` before moving the preview. It returns the file
path and selected text for each range. Lines and UTF-16 columns are one-based
and the end position is exclusive. If the selection is empty or the document
has unsaved changes, report the reason before applying a patch.

Run project shell commands in the shared terminal with
`rtk proxy melopita run --agent codex 'COMMAND'` for Codex or
`rtk proxy melopita run --agent claude-code 'COMMAND'` for Claude Code. Pass the
command line as a single argument. Commands run one after another share
the agent's first tab, which keeps its current directory and shell variables
between runs. Parallel commands use further tabs or wait in line, so do not
rely on state set by a command that ran in parallel.
On Windows the CLI opens Windows Terminal when the editor listener is absent.
Use `--standalone` to choose it explicitly or `--shell pwsh|powershell|cmd`
to select the shell that fits the command. Prefer PowerShell 7 for routine
commands, Windows PowerShell 5.1 for legacy modules and cmd for batch syntax.
Pass the original shell command to `melopita run`. The CLI uses RTK to shorten
supported output for the agent while the tab shows the complete output.
Use `--raw` when the caller needs the exact text.
Use the read, preview, and selection commands above directly. If a terminal
request loses its connection, check the outcome before repeating the command.
