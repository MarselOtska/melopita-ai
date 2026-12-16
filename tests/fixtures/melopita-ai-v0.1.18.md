---
name: melopita-ai
description: Use when working on local code with the melopita CLI installed to choose or remember the user's editor, file previews, and visible terminal for agent commands.
---

Check whether `melopita` is installed using the shell's command lookup. If it is absent, use the normal tools. When RTK is available, use `rtk proxy melopita` for CLI calls. Otherwise use `melopita` directly.

On first use, read the optional user file `~/.melopita/preferences.json`. If preferences are missing, ask in the user's language which editor they use and whether they want the integrated terminal when available or a separate terminal. Offer automatic shell choice unless they have a preference. Use choices they have already given. A one-off request applies immediately and changes the saved default only if requested. Save the agreed defaults as UTF-8 JSON in this user file, preserving unrelated keys.

Offer VS Code (`editor: vscode`), Antigravity Desktop (`editor: antigravity`), or ordinary file tools (`editor: none`). Store `terminal` (`integrated-when-available` or `standalone`) and `shell` (`auto`, `pwsh`, `powershell`, or `cmd`) separately. If an existing file cannot be parsed, explain the problem before replacing it.

- For VS Code and Antigravity Desktop, use `melopita read FILE [FIRST LAST]` for reads. Before a patch, run `melopita preview FILE [FIRST LAST]` for each file you will edit and wait for it to finish so the viewer captures the original. For a one-off editor choice, set the command's `MELOPITA_EDITOR` environment variable to `antigravity` or `vscode`. Otherwise the CLI reads the saved editor preference. Use ordinary file tools when the user chooses no editor.
- In Antigravity Desktop, open **Last AI Changes** from Plugins. Its local MCP server runs `melopita antigravity ABSOLUTE_WORKSPACE_PATH`. The panel follows reads and animates the next change to a previewed file. Use the standalone terminal for agent commands on Windows. The selection command and integrated terminal bridge currently apply to VS Code.
- In VS Code, run `melopita selection` for “edit this” before moving the preview.
- For the integrated terminal when available in VS Code, use `melopita run --agent AGENT 'COMMAND'`. On Windows this opens Windows Terminal when the workspace has no editor listener. With another IDE, explain which terminal is available and honor the user's choice. For a separate Windows Terminal tab, add `--standalone`. Pass the current agent as `codex` or `claude-code`.
- In a standalone tab, leave shell selection automatic unless the task or the user calls for `--shell pwsh`, `--shell powershell` (5.1), or `--shell cmd`. Selecting a shell explicitly opens a standalone tab. For other operating systems, only offer the connected editor terminal.
- Pass the original command as a single argument. The tab shows full output. The CLI uses RTK to summarize supported output for the agent. Use `--raw` when you need exact text or live streaming. Preserve the command's exit code. If a connection drops after submission, verify the outcome before repeating the command.
