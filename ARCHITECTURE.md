# How an edit reaches the editor

A coding agent invokes a hook. The Rust CLI identifies the workspace and turns the agent’s payload into an event. The extension consumes those events, resolves the affected editor and reconstructs the edit for replay. The browser demo uses a hard-coded example and has no access to the CLI.

## Keep the local process boundary

Rust already handles filesystem access, agent discovery and local storage. TypeScript fits the VS Code extension host. Keeping the two processes lets a short-lived hook run without launching an editor. The cost is a versioned protocol and separate packaging for each target.

| Responsibility | Start here | Keep out |
| --- | --- | --- |
| Agent payloads and discovery | src/claude.rs, src/setup/ | Editor UI |
| Replay and edit reconstruction | vscode/src/patch.ts | Agent configuration writes |
| Editor coordination | vscode/src/extension.ts | Provider-specific parsing |
| Public demo | docs/index.html | Real prompts, paths and credentials |

## Recommended next changes

1. Capture anonymized protocol fixtures for each provider. Test the same fixtures in Rust and TypeScript before changing event fields. Support the previous reader during upgrades.
2. Extract session selection and replay scheduling from the extension entry point as pure operations. Give them narrow interfaces for a clock, event source and editor. Test cancellation, duplicate events and out-of-order delivery.
3. Scale locally first. Measure replay lag, queue depth and history size on large patches. Bound queues per workspace and coalesce redundant previews while preserving final edits. Keep network services out of the replay path.
4. Before publishing binaries, test clean install and removal on all supported systems. Sign artifacts, publish checksums and require approval for release credentials. The inherited publishing workflow is an inactive template.

## Trust boundaries

Treat prompts, diffs, paths and hook payloads as sensitive input. Use trusted workspaces only. Inspect hook configuration before enabling a provider. Redact bug reports and avoid sharing session databases. The extension disables untrusted workspaces. This does not sandbox agents launched independently from a terminal.
