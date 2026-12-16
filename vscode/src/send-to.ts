import * as vscode from "vscode";
import { localClients, LocalClient } from "./local-clients";

const destinations = {
    codex: { label: "Codex · IDE", command: "chatgpt.addToThread", extension: "openai.chatgpt" },
    claude: { label: "Claude Code · IDE", command: "claude-vscode.insertAtMention", extension: "anthropic.claude-code" },
    antigravity: { label: "Antigravity · IDE", command: "antigravity.toggleChatFocus" },
    codexDesktop: { label: "Codex · Desktop", agent: "codex", kind: "Desktop" },
    claudeDesktop: { label: "Claude · Desktop", agent: "claude-code", kind: "Desktop" },
    antigravityDesktop: { label: "Antigravity · Desktop", agent: "gemini", kind: "Desktop" },
    codexCli: { label: "Codex · CLI", agent: "codex", kind: "CLI" },
    claudeCli: { label: "Claude Code · CLI", agent: "claude-code", kind: "CLI" }
} as const;
type Target = keyof typeof destinations;
const targets = Object.keys(destinations) as Target[];

function capture() {
    const editor = vscode.window.activeTextEditor;
    if (!vscode.workspace.isTrusted || !editor || editor.document.uri.scheme !== "file") return;
    const ranges = editor.selections.filter(s => !s.isEmpty);
    if (!ranges.length) return;
    const doc = editor.document;
    const version = doc.version;
    const file = doc.uri.fsPath;
    const text = ranges.map(s => {
        // A selection ending at column zero excludes that last line.
        const last = s.end.line + (s.end.character === 0 ? 0 : 1);
        return `${file}#L${s.start.line + 1}-L${last} (${s.start.line + 1}:${s.start.character + 1}–${s.end.line + 1}:${s.end.character + 1})\n${doc.getText(s)}`;
    }).join("\n\n");
    const canAttach = () => {
        return editor === vscode.window.activeTextEditor && !doc.isDirty && doc.version === version
            && editor.selections.length === 1 && editor.selection.isEqual(ranges[0]);
    };
    return { text, canAttach };
}

export function registerSendTo(context: vscode.ExtensionContext) {
    const terminals = new Map<vscode.Terminal, { target: Target; execution: vscode.TerminalShellExecution }>();
    let clients: LocalClient[] = [];
    let antigravity = false;
    const visible = new Set<Target>();

    function updateMenu() {
        for (const id of targets) {
            const dest = destinations[id];
            const show = "extension" in dest ? !!vscode.extensions.getExtension(dest.extension)
                : "command" in dest ? antigravity
                : clients.some(c => c.kind === dest.kind && c.agent === dest.agent)
                    || [...terminals.values()].some(t => t.target === id);
            if (visible.has(id) === show) continue;
            if (show) visible.add(id);
            else visible.delete(id);
            void vscode.commands.executeCommand("setContext", "melopita.sendTo." + id, show);
        }
    }

    // Populate context keys independently of opening the editor menu.
    updateMenu();
    const ideDiscovery = vscode.commands.getCommands(true).then(commands => {
        antigravity = commands.includes(destinations.antigravity.command);
        updateMenu();
    }, () => {});
    const clientDiscovery = localClients().catch(() => []).then(found => {
        clients = found;
        updateMenu();
    });

    function forget(terminal: vscode.Terminal) {
        if (terminals.delete(terminal)) updateMenu();
    }

    function register(command: string, id?: Target) {
        return vscode.commands.registerCommand(command, async () => {
            try { await send(id); }
            catch { void vscode.window.showErrorMessage("Could not prepare the selection for the chosen chat."); }
        });
    }

    context.subscriptions.push(
        vscode.extensions.onDidChange(updateMenu),
        vscode.window.onDidStartTerminalShellExecution(({ terminal, execution }) => {
            const match = /^\s*(codex|claude)(?:\.exe)?(?:\s|$)/i.exec(execution.commandLine.value);
            if (!match) return;
            terminals.set(terminal, { target: match[1].toLowerCase() === "codex" ? "codexCli" : "claudeCli", execution });
            updateMenu();
        }),
        vscode.window.onDidEndTerminalShellExecution(({ terminal, execution }) => {
            if (terminals.get(terminal)?.execution === execution) forget(terminal);
        }),
        vscode.window.onDidCloseTerminal(forget),
        ...targets.map(id => register("melopita.sendTo." + id, id)),
        register("melopita.sendTo")
    );

    async function send(id?: Target) {
        const selection = capture();
        if (!selection) return;
        if (!id) {
            await Promise.all([ideDiscovery, clientDiscovery]);
            const choices = targets.filter(t => visible.has(t)).map(target => ({
                target, label: destinations[target].label,
                description: "command" in destinations[target] && selection.canAttach() ? "Add to current chat" : "Copy for your open chat"
            }));
            if (!choices.length) {
                void vscode.window.showInformationMessage("No supported chat client was found.");
                return;
            }
            id = (await vscode.window.showQuickPick(choices, { title: "Send to…" }))?.target;
            if (!id) return;
        }
        if (!vscode.workspace.isTrusted) return;
        const dest = destinations[id];
        if ("command" in dest && selection.canAttach()) {
            try { await vscode.commands.executeCommand(dest.command); return; }
            catch { /* The integration may have closed. Keep the captured text. */ }
        }
        const matches = [...terminals].filter(([, t]) => t.target === id)
            .map(([terminal]) => ({ label: terminal.name, terminal }));
        const choice = matches.length > 1 ? await vscode.window.showQuickPick(matches, { title: dest.label }) : matches[0];
        if (matches.length && !choice) return;
        await vscode.env.clipboard.writeText(selection.text);
        if ("kind" in dest && dest.kind === "Desktop") {
            void vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: "Selection copied to clipboard."
            }, () => new Promise<void>(resolve => setTimeout(resolve, 3000)));
            return;
        }
        if (choice && terminals.get(choice.terminal)?.target === id) choice.terminal.show();
        void vscode.window.showInformationMessage(`Selection copied. Paste it into your open ${dest.label} chat.`);
    }
}
