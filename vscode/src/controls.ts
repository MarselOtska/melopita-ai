import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { CodexConnection } from "./codex-client";
import { codexHome, enableHooks, inspectHooks } from "./codex-hooks";
import { enableAgentHooks, hookNames, HookStatus, inspectAgentHooks, Provider, providers, settingsFiles } from "./agent-hooks";
import { bundledCli, installedCli, resolveCli } from "./cli";
import { CliStatus, discoverAgents, extensionBuild, inspectCli } from "./cli-status";
import { FollowTarget, names, sameTarget } from "./follow";
import { watchSetting } from "./watch";
import { watchPath } from "./watch-path";
import type { BeeStatus } from "./startup";

type Choice = vscode.QuickPickItem & { target?: FollowTarget };
type State = {
    connected: number; folders: number; editor: boolean; current: FollowTarget; name: string;
    starting: boolean; defaultTarget: FollowTarget; inherited: boolean; speed: string;
};

const showControls = "melopita.showControls";
const controlsView = "melopita.controls";
const webOptions: vscode.WebviewOptions = { enableScripts: true, localResourceRoots: [] };
export const toggleControls = "melopita.toggleControls";
// Agents the user has seen in the panel or already connected, shared by all windows.
const seenKey = "melopita.seenAgents";
const agentCommand = /\b(claude|codex|gemini|antigravity)\b/i;
const cliActions = ["install", "setup", "check", "hooks"];
const actions = new Map([
    ["setup", "melopita.setup"], ["install", "melopita.installCli"], ["map", "melopita.showMap"],
    ["speed", "melopita.setSpeed"], ["settings", "workbench.action.openSettings"]
]);

// The same bee as media/layers.svg, inline so controls.js can move the pupils
// towards the pointer and blink. Each eye is a group the script scales for a blink.
const beeEye = (cx: number, iris: string) => `<g class="eye" data-cx="${cx}" data-cy="7.05">
<circle cx="${cx}" cy="7.05" r="2.35" fill="${iris}"/>
<g class="pupil"><circle cx="${cx}" cy="7.2" r="1.1" fill="#161821"/><circle cx="${cx + 0.45}" cy="6.75" r="0.38" fill="#fff"/></g></g>`;
const beeMarkup = `<svg id="bee" viewBox="0 0 16 16" width="34" height="34" aria-hidden="true">
<path fill="#ffb535" d="M1 5 L8 0.6 L15 5 L15 11 L8 15.4 L1 11 Z"/><path fill="#41230c" d="M3 10 L13 10 L11 11.5 L5 11.5 Z"/>
${beeEye(5, "#fff7da")}${beeEye(11, "#fff7da")}</svg>`;

// Stable keys keep a click on a session from selecting a different row after a refresh.
export function targetKey(target: FollowTarget) {
    return Buffer.from(JSON.stringify(target)).toString("base64url");
}

// Custom agents register through their own hooks and have no known executable.
type Agents = Pick<ReadonlyMap<string, unknown>, "has">;
function available(target: FollowTarget, agents?: Agents) {
    return typeof target === "string" || !Object.hasOwn(names, target.agent) || !!agents?.has(target.agent)
        || (target.agent === "gemini" && !!agents?.has("antigravity"));
}

export function controlRows(choices: Choice[], current: FollowTarget, agents?: Agents) {
    return choices.flatMap(({ target, label, description }) => {
        if (!target) return [];
        const session = typeof target === "object" && !!target.session;
        return [{
            key: targetKey(target), selected: sameTarget(target, current), disabled: !available(target, agents),
            label: label.replace(/^(?:\s*\$\([\w-]+\) )+/, ""),
            detail: description?.replace(/^Current(?: · |$)/, ""),
            session, child: session && !!target.subagent, active: /^(?:\s*\$\(arrow-small-right\) )?\$\(circle-filled\)/.test(label),
            agent: typeof target === "object" ? target.agent : undefined
        }];
    });
}

// Keep threads with their parent when folding older sessions. An active or
// explicitly followed thread must stay visible even in an older group.
export function recentSessions(rows: ReturnType<typeof controlRows>) {
    const groups: (typeof rows)[] = [];
    for (const row of rows) {
        if (!row.session) continue;
        if (!row.child || !groups.length) groups.push([]);
        groups[groups.length - 1].push(row);
    }
    return groups.flatMap((group, i) => {
        const older = i >= 3 && !group.some(row => row.active || row.selected);
        return group.map(row => ({ ...row, older }));
    });
}

// The panel's preferred width in CSS pixels when it opens a new split.
export const panelWidth = 360;

// VS Code draws the tab before it starts the webview. Only the extension
// and the CLI in use count here, never a separate, unused bundled copy.
export function controlsTitle(extensionTest: boolean, cliTest: boolean) {
    if (!extensionTest && !cliTest) return "Melopita";
    const components = extensionTest ? (cliTest ? "Ext + CLI" : "Extension") : "CLI";
    return `Melopita · TEST (${components})`;
}

// The webview reports its width in the new, evenly split group, so the two
// groups together span about twice that. Editor layout sizes are proportions.
export async function narrowPanel(width: unknown) {
    if (typeof width !== "number" || !(width > panelWidth + 40)) return;
    await vscode.commands.executeCommand("vscode.setEditorLayout",
        { orientation: 0, groups: [{ size: 2 * width - panelWidth }, { size: panelWidth }] });
}

function connection(state: State) {
    if (state.starting) return "Connecting…";
    if (!state.folders) return "No folder open";
    if (!state.connected) return "Listener unavailable";
    return state.folders === 1 ? "Connected" : `${state.connected}/${state.folders} folders connected`;
}

export class Controls {
    private view?: vscode.WebviewPanel;
    private sourceGroup?: vscode.TabGroup;
    private state?: State;
    private cli?: CliStatus;
    private listenerCli?: Pick<CliStatus, "label" | "build">;
    private checkId = 0;
    private agents?: ReadonlyMap<string, "cli" | "desktop">;
    // Detected agents that still need setup and that the user hasn't seen yet.
    private readonly unseen = new Set<Provider>();
    private scanned = false;
    private readonly codex = new CodexConnection();
    private readonly hooks = new Map<Provider, HookStatus>();
    private hookCheck = 0;
    private scanning?: Promise<void>;
    private hooksRequested = false;
    private discoveryFailed = false;
    private terminal = true;
    private readonly version: string;
    private readonly terminalWatch: ReturnType<typeof watchSetting>;
    private readonly pending = new Set<string>();

    constructor(private context: vscode.ExtensionContext, private choices: () => Choice[],
        private select: (target: FollowTarget | undefined) => Promise<void>, private status: BeeStatus,
        private setEditorWatch: (enabled: boolean) => Promise<void>, private offerLive?: () => Promise<boolean>) {
        this.version = context.extension.packageJSON.version;
        this.terminalWatch = watchSetting("terminal", enabled => { this.terminal = enabled; this.render(); });
        context.subscriptions.push(this.codex, this.terminalWatch, { dispose: () => this.view?.dispose() },
            vscode.window.registerWebviewPanelSerializer(controlsView, {
                deserializeWebviewPanel: async view => {
                    // A hidden tab may be restored after the user opened a new panel.
                    if (this.view) { view.dispose(); return; }
                    view.webview.options = webOptions;
                    this.attach(view, false);
                }
            }),
            // Installing an app or running a setup command usually ends with a return
            // to this window, so new agents are noticed even with the panel closed.
            vscode.window.onDidChangeWindowState(state => {
                if (state.focused) void (this.refreshPanel() ?? this.scanAgents());
            }),
            vscode.window.onDidEndTerminalShellExecution(event => {
                if (this.view?.visible || agentCommand.test(event?.execution.commandLine.value ?? "")) void this.scanAgents();
            }),
            vscode.commands.registerCommand(showControls, () => this.show()),
            vscode.commands.registerCommand(toggleControls, () => this.toggle()));
        void this.checkCli();
    }

    async checkCli() {
        const id = ++this.checkId;
        const cli = await inspectCli(this.context.extensionPath);
        if (id !== this.checkId) return;
        this.cli = cli;
        this.render();
    }

    private roots() {
        return (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === "file").map(f => f.uri.fsPath);
    }

    private seen() {
        return new Set(this.context.globalState.get<string[]>(seenKey));
    }

    private isNew(agent: Provider) {
        return !!this.agents?.has(agent) && !this.unseen.has(agent) && !this.seen().has(agent);
    }

    private markSeen(agents: Provider[]) {
        const seen = this.seen(), added = agents.filter(agent => !seen.has(agent));
        for (const agent of agents) this.unseen.delete(agent);
        if (added.length) void this.context.globalState.update(seenKey, [...seen, ...added]);
        this.notify();
    }

    // Another window may have shown an agent to the user in the meantime.
    private newAgents() {
        const seen = this.seen();
        return providers.filter(agent => this.unseen.has(agent) && !seen.has(agent)).map(id => ({ id,
            name: this.agents?.get(id) === "desktop" ? hookNames[id].replace(/ Desktop$/, "") + " Desktop" : hookNames[id] }));
    }

    private notify() {
        const names = this.newAgents().map(agent => agent.name);
        this.status.notify(names.length
            ? `New agent${names.length > 1 ? "s" : ""} detected: ${names.join(", ")}. Open Melopita to set up hooks.` : undefined);
    }

    // With the panel closed, only check agents that could be worth announcing.
    private async checkHooks() {
        const visible = !!this.view?.visible;
        const agents = providers.filter(agent => visible ? this.agents?.has(agent) : this.isNew(agent));
        if (!agents.length) return;
        const id = ++this.hookCheck;
        await Promise.all(agents.map(async agent => {
            const hooks = agent === "codex" ? await inspectHooks(this.codex, this.roots()) : await inspectAgentHooks(agent);
            if (id !== this.hookCheck) return;
            this.hooks.set(agent, hooks);
            // An agent that already reports to Melopita is not news, for example after an update.
            if (!hooks.action && !hooks.detail) this.markSeen([agent]);
            else if (this.isNew(agent)) {
                this.unseen.add(agent);
                this.notify();
            }
            this.send();
        }));
    }

    private scanAgents(refreshHooks = false) {
        // A refresh can join a periodic scan that hasn't returned yet.
        this.hooksRequested ||= refreshHooks;
        return this.scanning ??= this.discover();
    }

    private async discover() {
        let agents;
        try { agents = await discoverAgents(this.context.extensionPath); }
        finally { this.scanning = undefined; }
        const changed = providers.some(agent => !!this.agents?.has(agent) !== !!agents?.has(agent));
        this.agents = agents;
        const check = this.hooksRequested || changed || providers.some(agent => this.isNew(agent));
        this.hooksRequested = false;
        for (const agent of providers) {
            if (agents?.has(agent)) continue;
            this.hooks.delete(agent);
            if (agents) this.unseen.delete(agent);
        }
        this.discoveryFailed = !agents;
        this.notify();
        this.send();
        // Live writing only shows in Auto, for someone who follows an agent.
        if (agents?.has("claude-code") && this.state?.speed === "Auto" && this.state.current !== "off") {
            void this.offerLive?.().then(enabled => enabled ? this.refreshPanel() : undefined);
        }
        if (check) await this.checkHooks();
    }

    private refreshPanel() {
        if (this.view?.visible) return Promise.all([this.checkCli(), this.scanAgents(true)]);
    }

    private choice(key: unknown) {
        return this.choices().find(row => row.target && targetKey(row.target) === key && available(row.target, this.agents))?.target;
    }

    private followKey(key: unknown) {
        const target = this.choice(key);
        if (target) return this.select(target);
    }

    private async handleAction(action: unknown, key: unknown, enabled: unknown) {
        if (typeof action !== "string" || this.pending.has(action)) return;
        if (cliActions.includes(action) && cliActions.some(a => this.pending.has(a))) return;
        if (action !== "follow" && action !== "inherit") this.pending.add(action);
        try {
            if (action === "follow") return await this.followKey(key);
            if (action === "inherit" && this.state && available(this.state.defaultTarget, this.agents)) return await this.select(undefined);
            if (action === "check") {
                this.send();
                return await this.refreshPanel();
            }
            if (action === "hooks") {
                if (!this.view?.visible || !vscode.workspace.isTrusted || typeof key !== "string") return;
                const agent = providers.find(id => this.agents?.has(id) && key === id + ":" + this.hooks.get(id)?.revision);
                const status = agent && this.hooks.get(agent);
                if (!agent || !status?.action || !status.revision) return;
                this.send();
                try {
                    if (agent === "codex") await enableHooks(this.codex, this.roots(), status.revision);
                    else await enableAgentHooks(agent, status.revision);
                }
                finally { await this.checkHooks(); }
                return;
            }
            if (action === "default") {
                this.send();
                const target = this.choice(key);
                if (!target || (typeof target === "object" && (target.session || target.subagent))) return;
                const value = typeof target === "string" ? target : "agent:" + target.agent;
                return await vscode.workspace.getConfiguration("melopita").update("defaultFollow", value, vscode.ConfigurationTarget.Global);
            }
            if (action === "editor" || action === "terminal") {
                if (typeof enabled !== "boolean") return;
                this.send();
                if (action === "editor") return await this.setEditorWatch(enabled);
                return await this.terminalWatch.set(resolveCli(this.context.extensionPath), enabled);
            }
            const command = actions.get(action);
            if (!command || (action === "install" && !this.cliStatus()?.action)) return;
            if (action === "settings") return await vscode.commands.executeCommand(command, "@ext:MarselOtska.melopita");
            this.send();
            return await vscode.commands.executeCommand(command);
        } catch (error) {
            void vscode.window.showErrorMessage(`Melopita: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.pending.delete(action);
            this.send();
        }
    }

    update(state: State) {
        this.state = state;
        this.render();
    }

    private render() {
        const s = this.state;
        if (!s) return;
        // Replacing an executable on disk doesn't replace an open listener.
        // Remember its build even when the controls tab is closed.
        if (!s.connected) this.listenerCli = undefined;
        else if (!this.listenerCli && this.cli?.build) {
            this.listenerCli = { label: this.cli.label, build: this.cli.build };
        }
        if (!s.starting && this.cli) {
            this.status.ready(s.name);
            if (!this.scanned) {
                this.scanned = true;
                void this.scanAgents();
            }
        }
        this.send();
    }

    private cliStatus() {
        // Development builds can share the previous version number until the release PR.
        if (this.cli?.canReinstall && [...this.hooks.values()].some(h => h.needsUpdate)) {
            return { ...this.cli, detail: "Hook controls require the bundled CLI.", action: "Reinstall CLI" };
        }
        return this.cli;
    }

    private title() {
        return controlsTitle(extensionBuild.channel === "Test", (this.listenerCli ?? this.cli)?.build?.channel === "Test");
    }

    private send() {
        const s = this.state;
        if (!this.view || !s) return;
        const title = this.title();
        if (this.view.title !== title) this.view.title = title;
        if (!this.view.visible) return;
        const live = this.listenerCli;
        const changed = live && (live.label !== this.cli?.label || live.build?.id !== this.cli?.build?.id
            || live.build?.channel !== this.cli?.build?.channel || live.build?.name !== this.cli?.build?.name);
        const rows = controlRows(this.choices(), s.current, this.agents);
        void this.view.webview.postMessage({
            version: this.version, extensionBuild, cli: this.cliStatus(), connection: connection(s), connected: !!s.connected,
            listener: changed ? live : undefined,
            editor: s.editor, terminal: this.terminal, speed: s.speed, discoveryFailed: this.discoveryFailed,
            checkingAgents: !this.agents && !this.discoveryFailed,
            hooks: Object.fromEntries(providers.filter(id => this.agents?.has(id))
                .map(id => [id, this.hooks.get(id) ?? { label: "Checking…" }])),
            newAgents: this.newAgents(),
            defaultKey: targetKey(s.defaultTarget), inherited: s.inherited, pending: [...this.pending],
            rows: [...rows.filter(row => !row.session), ...recentSessions(rows)]
        });
    }

    // The status item opens the panel and a second click closes it. A panel
    // hidden behind another tab is brought forward instead of closed.
    private toggle() {
        if (this.view?.visible) this.view.dispose();
        else this.show();
    }

    // preserveFocus alone still opens the document in the focused webview's group.
    // Resolve the group at each reveal because VS Code renumbers columns on moves.
    get editorColumn(): vscode.ViewColumn | undefined {
        if (!this.view) return;
        const { activeTabGroup, all } = vscode.window.tabGroups;
        const panel = this.view.viewColumn ?? (this.view.active ? activeTabGroup.viewColumn : undefined);
        if (activeTabGroup.viewColumn !== panel) return activeTabGroup.viewColumn;
        const others = all.filter(group => group.viewColumn !== panel);
        return (others.find(group => group === this.sourceGroup) ?? others[0])?.viewColumn
            ?? vscode.ViewColumn.Beside;
    }

    private show() {
        if (this.view) {
            this.view.reveal(this.view.viewColumn);
            this.send();
            return;
        }
        const singleGroup = vscode.window.tabGroups?.all.length === 1;
        this.sourceGroup = vscode.window.tabGroups?.activeTabGroup;
        const view = vscode.window.createWebviewPanel(controlsView, this.title(),
            { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, webOptions);
        this.attach(view, singleGroup);
    }

    private attach(view: vscode.WebviewPanel, narrow: boolean) {
        this.view = view;
        view.title = this.title();
        view.iconPath = vscode.Uri.joinPath(this.context.extensionUri, "media", "layers.svg");
        const web = view.webview;
        const receive = web.onDidReceiveMessage(message => {
            if (message?.action === "ready") {
                // Only resize a new split. A restored panel already has a layout.
                if (narrow) {
                    narrow = false;
                    if (vscode.window.tabGroups.all.length === 2 && view.viewColumn === vscode.ViewColumn.Two) void narrowPanel(message.width);
                }
                this.send();
                return this.refreshPanel();
            }
            if (message?.action === "discover") return view.visible ? this.scanAgents() : undefined;
            if (message?.action === "seen") {
                if (!Array.isArray(message.agents)) return;
                this.markSeen([...this.unseen].filter(agent => message.agents.includes(agent)));
                return this.send();
            }
            return this.handleAction(message?.action, message?.key, message?.enabled);
        });
        const visibility = view.onDidChangeViewState(() => {
            if (!view.visible) return;
            this.send();
            void this.refreshPanel();
        });
        // A global install may also be replaced atomically by another window or Cargo.
        const installed = installedCli();
        let refresh: NodeJS.Timeout | undefined;
        let cliChanged = false;
        const refreshHooks = () => {
            if (!view.visible) return;
            // A single atomic save can produce several notifications.
            refresh ??= setTimeout(() => {
                refresh = undefined;
                if (!view.visible) return;
                if (cliChanged) void this.checkCli();
                cliChanged = false;
                if (!this.pending.has("hooks")) void this.checkHooks();
            }, 100);
        };
        const cliWatcher = watchPath(installed, () => { cliChanged = true; refreshHooks(); });
        const configs = ["config.toml", "hooks.json"].map(file => path.join(codexHome, file)).concat(settingsFiles);
        const watchers = configs.map(file => watchPath(file, refreshHooks));
        const folders = vscode.workspace.onDidChangeWorkspaceFolders(refreshHooks);
        view.onDidDispose(() => {
            this.hookCheck++;
            this.hooks.clear();
            folders.dispose();
            clearTimeout(refresh);
            watchers.forEach(w => w.dispose());
            cliWatcher.dispose();
            receive.dispose();
            visibility.dispose();
            if (this.view === view) {
                this.view = undefined;
                this.sourceGroup = undefined;
            }
        });
        // Send the two small bundled assets with the document so first paint
        // doesn't wait on separate webview resource requests. Live data stays
        // on the message channel and never becomes executable markup.
        const nonce = randomBytes(16).toString("hex");
        const css = readFileSync(path.join(__dirname, "../media/controls.css"), "utf8");
        const script = readFileSync(path.join(__dirname, "../media/controls.js"), "utf8");
        web.html = `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">${css}</style></head><body>
<main>
<header>${beeMarkup}<div><h1>Melopita</h1>
<button id="test-builds" data-page="settings" title="View versions and updates" hidden></button></div>
<div id="connection" role="status">Connecting…</div></header>
<nav role="tablist" aria-label="Melopita">
<button role="tab" id="live-tab" aria-controls="live" aria-selected="true">Live</button>
<button role="tab" id="agents-tab" aria-controls="agents" aria-selected="false" tabindex="-1">Agents</button>
<button role="tab" id="settings-tab" aria-controls="settings" aria-selected="false" tabindex="-1">Settings</button>
</nav>
<div id="live" role="tabpanel" aria-labelledby="live-tab">
<section aria-label="Live coding">
<div class="setting"><label for="follow">Follow</label><select id="follow" disabled></select></div>
<div class="setting"><span id="speed-label">Typing speed</span>
<button id="speed" data-action="speed" aria-labelledby="speed-label speed-value" disabled><span id="speed-value"></span></button></div>
<button id="paused" data-page="settings" hidden>Live edits are off. Open Settings</button>
<button id="agent-help" data-page="agents" hidden></button>
<button id="restart" data-page="settings" hidden>CLI changed. Review versions before reloading</button>
</section>
<section aria-labelledby="sessions-title">
<div class="section-title"><h2 id="sessions-title">Sessions</h2><span id="active"></span></div>
<div id="sessions"></div>
<p id="empty-sessions" hidden>No recent sessions. Start an agent in this workspace to see it here.</p>
<button id="more" aria-controls="sessions" aria-expanded="false" hidden>Show all sessions</button>
</section>
<button class="link" data-action="map"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15m6-12v15"/></svg>Project map</button>
</div>
<div id="agents" role="tabpanel" aria-labelledby="agents-tab" hidden>
<section aria-labelledby="connections-title">
<h2 id="connections-title">Agent connections</h2>
<p id="discovery" role="status">Looking for agents…</p>
${providers.map(id => `<div class="agent" data-hooks="${id}" hidden>
<div class="setting"><span>${hookNames[id]}</span><span class="new" hidden>New</span><span class="hook-status" role="status"></span></div>
<p class="hook-detail" hidden></p>
<code class="hook-command" hidden></code>
<div class="cli-actions" hidden><button data-action="hooks" data-agent-name="${hookNames[id]}"></button></div>
</div>`).join("")}
<p id="other-agents" hidden></p>
<div class="cli-actions"><button data-action="setup">Set up agents</button></div>
<button class="link" id="cli-help" data-page="settings" hidden>Manage CLI in Settings</button>
</section>
<section id="missing" aria-labelledby="missing-title" hidden>
<h2 id="missing-title">Not detected</h2><p></p>
</section>
</div>
<div id="settings" role="tabpanel" aria-labelledby="settings-tab" hidden>
<section aria-labelledby="preferences-title">
<h2 id="preferences-title">Preferences</h2>
<p>These settings apply across projects. Choose a different agent in Live for this project.</p>
<div class="setting"><label for="default">Default agent</label><select id="default" disabled></select></div>
<div class="setting"><span id="editor-label">Show live edits</span><button role="switch" aria-checked="false" aria-labelledby="editor-label" id="editor" data-action="editor" disabled></button></div>
<div class="setting"><span id="terminal-label">Show terminal commands</span><button role="switch" aria-checked="false" aria-labelledby="terminal-label" id="terminal" data-action="terminal" disabled></button></div>
<button class="link" data-action="settings">Open VS Code settings<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18 18 6M6 6h12v12"/></svg></button>
</section>
<section aria-labelledby="versions-title" id="versions">
<h2 id="versions-title" tabindex="-1">Versions &amp; updates</h2>
<p id="reload" hidden>CLI changed. Reload the window to use the new version.</p>
<dl id="builds">
<div id="extension"><dt>Extension</dt><dd><span></span><strong hidden></strong><small></small></dd></div>
<div id="listener" hidden><dt>Live listener</dt><dd><span></span><strong hidden></strong><small></small></dd></div>
<div id="cli"><dt>CLI in use</dt><dd><span>Checking…</span><strong hidden></strong><small></small></dd></div>
<div id="bundled" hidden><dt>Bundled CLI</dt><dd><span></span><strong hidden></strong><small></small></dd></div>
</dl>
<div id="cli-detail" role="status"></div>
<div class="cli-actions">
<button data-action="install" hidden>Install CLI Globally</button>
<button data-action="check">${bundledCli(this.context.extensionPath) ? "Check for Updates" : "Check CLI"}</button>
</div>
</section>
</div></main>
<script nonce="${nonce}">${script}</script></body></html>`;
    }
}
