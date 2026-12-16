const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const updates = [], switches = [];
const vscode = { ConfigurationTarget: { Global: 1 },
    workspace: { getConfiguration: () => ({ get: () => "off", update: (...args) => updates.push(args) }) },
    StatusBarAlignment: { Right: 2 }, ViewColumn: { Beside: -2, Two: 2 },
    Uri: { joinPath: (...parts) => parts.join("/") } };
const load = Module._load;
Module._load = function(id, ...args) {
    if (id === "vscode") return vscode;
    if (id === "./watch") return { watchSetting: () => ({ dispose() {}, set: (_, enabled) => switches.push(["terminal", enabled]) }) };
    return load.call(this, id, ...args);
};
const { controlRows, recentSessions, targetKey, Controls, controlsTitle, narrowPanel, panelWidth } = require("../out/controls");
const cliStatus = require("../out/cli-status");
const codexHooks = require("../out/codex-hooks");
const agentHooks = require("../out/agent-hooks");
vscode.workspace.onDidChangeWorkspaceFolders = () => ({ dispose() {} });
vscode.workspace.isTrusted = true;
const { BeeStatus, wakeFrames, lookFrames } = require("../out/startup");
Module._load = load;

test("the bee font and the panel are included in the extension manifest", () => {
    const { activationEvents, contributes } = require("../package.json");
    const icon = contributes.icons["melopita-bee"].default;
    assert.equal(readFileSync(path.resolve(__dirname, "..", icon.fontPath)).toString("ascii", 0, 4), "wOFF");
    assert.ok(contributes.commands.some(c => c.command === "melopita.showControls"));
    assert.ok(activationEvents.includes("onWebviewPanel:melopita.controls"));
});

test("the native controls tab identifies which components are test builds", () => {
    assert.equal(controlsTitle(false, false), "Melopita");
    assert.equal(controlsTitle(true, false), "Melopita · TEST (Extension)");
    assert.equal(controlsTitle(false, true), "Melopita · TEST (CLI)");
    assert.equal(controlsTitle(true, true), "Melopita · TEST (Ext + CLI)");
});

test("startup wakes the bee, loops until ready and stops on disposal or reduced motion", t => {
    const item = { show: t.mock.fn(), dispose: t.mock.fn() };
    vscode.window = { createStatusBarItem: () => item };
    const timers = [];
    const timer = t.mock.method(global, "setTimeout", (fn, ms) => { timers.push({ fn, ms }); return timers.length; });
    const clear = t.mock.method(global, "clearTimeout", () => {});
    const tick = () => timers.at(-1).fn();
    const manifest = require("../package.json");
    assert.ok(manifest.activationEvents.includes("*"));
    const expect = frames => {
        for (const [icon, ms] of frames) {
            assert.equal(item.text, "$(melopita-" + icon + ")");
            assert.equal(item.accessibilityInformation.label, "Melopita is starting");
            assert.equal(timers.at(-1).ms, ms);
            assert.ok(manifest.contributes.icons["melopita-" + icon]);
            tick();
        }
    };

    // Ready before the bee is awake: it still wakes up and looks around once.
    const status = new BeeStatus();
    assert.equal(item.show.mock.callCount(), 1);
    status.ready("Codex");
    expect(wakeFrames);
    status.ready("Auto");
    expect(lookFrames);
    assert.equal(item.text, "$(melopita-bee) Melopita (Auto)");
    assert.equal(item.accessibilityInformation.label, "Melopita (Auto)");
    const settled = timers.length;

    // Not ready yet: keep looping, then settle at the end of the current loop.
    const slow = new BeeStatus();
    expect(wakeFrames);
    expect(lookFrames);
    expect(lookFrames.slice(0, 3));
    slow.ready("Off");
    expect(lookFrames.slice(3));
    assert.equal(item.text, "$(melopita-bee) Melopita (Off)");

    new BeeStatus().dispose();
    assert.equal(clear.mock.calls.at(-1).arguments[0], timers.length);
    t.mock.method(vscode.workspace, "getConfiguration", () => ({ get: () => "on" }));
    const before = timer.mock.callCount();
    const reduced = new BeeStatus();
    assert.equal(item.text, "$(melopita-bee)");
    reduced.ready("Off");
    assert.equal(item.text, "$(melopita-bee) Melopita (Off)");
    reduced.dispose();
    assert.equal(timer.mock.callCount(), before);
    assert.ok(settled > wakeFrames.length);
});

function memory(saved = {}) {
    return { get: key => saved[key], update: async (key, value) => { saved[key] = value; } };
}

test("a newly installed agent is announced until the user sees it or connects it", async t => {
    const disposable = { dispose() {} }, notices = [], messages = [], saved = {};
    const flush = () => new Promise(setImmediate);
    let focus, terminal, detected = new Map([["codex", "cli"]]);
    const statuses = { codex: { label: "Enabled · 5/5" } };
    const unconfigured = { label: "Not configured · 0/5", action: "Set up hooks", detail: "Run this command", revision: "r" };
    t.mock.method(cliStatus, "inspectCli", async () => ({ label: "Global v1" }));
    const discover = t.mock.method(cliStatus, "discoverAgents", async () => detected);
    t.mock.method(codexHooks, "inspectHooks", async () => statuses.codex);
    const inspect = t.mock.method(agentHooks, "inspectAgentHooks", async agent => statuses[agent] ?? unconfigured);
    const commands = {};
    vscode.commands = { registerCommand(id, fn) { commands[id] = fn; return disposable; }, executeCommand() {} };
    let panel;
    vscode.window = {
        registerWebviewPanelSerializer: () => disposable,
        onDidChangeWindowState(fn) { focus = fn; return disposable; },
        onDidEndTerminalShellExecution(fn) { terminal = fn; return disposable; },
        createWebviewPanel: () => panel = { visible: true, onDidChangeViewState: () => disposable, onDidDispose(fn) { this.dispose = fn; },
            webview: { onDidReceiveMessage(fn) { this.receive = fn; return disposable; }, postMessage(m) { messages.push(m); } } }
    };
    const create = () => new Controls({ extension: { packageJSON: { version: "1" } }, extensionUri: "root", extensionPath: "test",
        subscriptions: [], globalState: memory(saved) }, () => [], () => {}, { ready() {}, notify: n => notices.push(n) }, () => {});
    const state = { connected: 1, folders: 1, current: "auto", defaultTarget: "auto", speed: "Auto", name: "Auto" };
    const controls = create();
    await flush();
    controls.update(state);
    await flush();
    // Codex already reports to Melopita, so the first scan stays quiet.
    assert.equal(discover.mock.callCount(), 1);
    assert.equal(notices.at(-1), undefined);
    assert.deepEqual(saved["melopita.seenAgents"], ["codex"]);

    // With the panel closed, returning to the window is enough to notice the app.
    detected = new Map([["claude-code", "desktop"], ["codex", "cli"]]);
    focus({ focused: false });
    await flush();
    assert.equal(discover.mock.callCount(), 1);
    focus({ focused: true });
    await flush();
    assert.match(notices.at(-1), /^New agent detected: Claude Code Desktop\./);
    focus({ focused: true });
    await flush();
    assert.equal(inspect.mock.callCount(), 1);

    // A terminal install is noticed at once. Unrelated commands don't start a scan.
    const ran = value => terminal({ execution: { commandLine: { value } } });
    const scans = discover.mock.callCount();
    ran("git status");
    await flush();
    assert.equal(discover.mock.callCount(), scans);
    detected = new Map([...detected, ["gemini", "cli"]]);
    ran("npm install -g @google/gemini-cli");
    await flush();
    assert.match(notices.at(-1), /^New agents detected: Claude Code Desktop, Gemini CLI\./);

    commands["melopita.showControls"]();
    await panel.webview.receive({ action: "ready" });
    assert.deepEqual(messages.at(-1).newAgents,
        [{ id: "claude-code", name: "Claude Code Desktop" }, { id: "gemini", name: "Gemini CLI" }]);
    panel.webview.receive({ action: "seen", agents: "claude-code" });
    panel.webview.receive({ action: "seen", agents: ["claude-code", "unknown"] });
    assert.deepEqual(messages.at(-1).newAgents.map(agent => agent.id), ["gemini"]);
    assert.deepEqual(saved["melopita.seenAgents"], ["codex", "claude-code"]);

    // Connecting an agent also settles its notice.
    statuses.gemini = { label: "Enabled · 3/3" };
    await panel.webview.receive({ action: "check" });
    assert.deepEqual(messages.at(-1).newAgents, []);
    assert.equal(notices.at(-1), undefined);
    panel.dispose();

    // The next session remembers, even though Claude Code still has no hooks.
    create().update(state);
    await flush();
    await flush();
    assert.equal(notices.at(-1), undefined);
});

test("live writing is offered only to someone following Claude Code in Auto", async t => {
    const disposable = { dispose() {} }, offer = t.mock.fn(async () => false);
    const flush = () => new Promise(setImmediate);
    let focus, detected = new Map([["claude-code", "cli"]]);
    t.mock.method(cliStatus, "inspectCli", async () => ({ label: "Global v1" }));
    t.mock.method(cliStatus, "discoverAgents", async () => detected);
    t.mock.method(codexHooks, "inspectHooks", async () => ({ label: "Enabled · 5/5" }));
    t.mock.method(agentHooks, "inspectAgentHooks", async () => ({ label: "Enabled · 7/7" }));
    vscode.commands = { registerCommand: () => disposable, executeCommand() {} };
    vscode.window = { registerWebviewPanelSerializer: () => disposable, onDidEndTerminalShellExecution: () => disposable,
        onDidChangeWindowState(fn) { focus = fn; return disposable; } };
    const controls = new Controls({ extension: { packageJSON: { version: "1" } }, extensionUri: "root", extensionPath: "test",
        subscriptions: [], globalState: memory() }, () => [], () => {}, { ready() {}, notify() {} }, () => {}, offer);
    const state = { connected: 1, folders: 1, current: "auto", defaultTarget: "auto", speed: "Auto", name: "Auto" };
    await flush();
    for (const [change, agents, calls] of [[{ current: "off" }, detected, 0], [{ speed: "80 chars/s" }, detected, 0],
        [{}, new Map([["codex", "cli"]]), 0], [{}, detected, 1]]) {
        detected = agents;
        controls.update({ ...state, ...change });
        focus({ focused: true });
        await flush();
        assert.equal(offer.mock.callCount(), calls);
    }
});

test("the status item marks a notice without losing the selected target", t => {
    const item = { show() {}, dispose() {} };
    vscode.window = { createStatusBarItem: () => item };
    t.mock.method(vscode.workspace, "getConfiguration", () => ({ get: () => "on" }));
    const status = new BeeStatus();
    status.ready("Auto");
    status.notify("New agent detected");
    assert.equal(item.text, "$(melopita-bee) Melopita (Auto) $(bell-dot)");
    assert.equal(item.tooltip, "New agent detected");
    assert.equal(item.accessibilityInformation.label, "Melopita (Auto). New agent detected");
    status.notify(undefined);
    assert.equal(item.text, "$(melopita-bee) Melopita (Auto)");
    assert.equal(item.tooltip, undefined);
});

test("the status label opens one right-hand panel and reflects only the selected target", async t => {
    const config = vscode.workspace.getConfiguration();
    t.mock.method(vscode.workspace, "getConfiguration", () => ({ ...config, get: () => "on" }));
    const status = { show() {} }, commands = {}, panels = [], messages = [], executed = [];
    const disposable = { dispose() {} };
    let focus, terminal, detected = new Map([["codex", "cli"]]);
    const discover = t.mock.method(cliStatus, "discoverAgents", async () => detected);
    const hooks = t.mock.method(codexHooks, "inspectHooks", async () => ({ label: "Disabled", action: "Enable all", revision: "seen" }));
    const enable = t.mock.method(codexHooks, "enableHooks", async () => {
        hooks.mock.mockImplementation(async () => ({ label: "Enabled · 5/5" }));
    });
    const inspect = t.mock.method(cliStatus, "inspectCli", async () => ({
        label: "Bundled v0.1.4", detail: "Global CLI not installed.", action: "Install CLI Globally"
    }));
    vscode.commands = {
        registerCommand(id, callback) { commands[id] = callback; return disposable; },
        executeCommand(id) { executed.push(id); }
    };
    vscode.window = {
        registerWebviewPanelSerializer: () => disposable,
        onDidChangeWindowState(fn) { focus = fn; return disposable; },
        onDidEndTerminalShellExecution(fn) { terminal = fn; return disposable; },
        createStatusBarItem: () => status,
        createWebviewPanel(type, title, column, options) {
            assert.equal(type, "melopita.controls");
            assert.equal(column.viewColumn, vscode.ViewColumn.Beside);
            assert.equal(options.enableScripts, true);
            assert.deepEqual(options.localResourceRoots, []);
            const view = {
                visible: true, reveal: t.mock.fn(), onDidChangeViewState: () => disposable,
                onDidDispose(fn) { this.dispose = fn; },
                webview: { asWebviewUri: uri => uri, onDidReceiveMessage(fn) { this.receive = fn; return disposable; },
                    postMessage(message) { messages.push(message); } }
            };
            panels.push(view);
            return view;
        }
    };
    const selected = [];
    const controls = new Controls({ extension: { packageJSON: { version: "1" } }, extensionUri: "root",
        extensionPath: "test", subscriptions: [], globalState: memory() }, () => [
            { label: "$(sparkle) Auto", target: "auto" }, { label: "$(account) Codex", target: { agent: "codex" } },
            { label: "Session", target: { agent: "codex", session: "s" } }
        ], target => selected.push(target), new BeeStatus(), enabled => switches.push(["editor", enabled]));
    const state = { defaultTarget: "auto", inherited: true, starting: false, connected: 1, folders: 2, editor: false,
        current: "auto", name: "Auto", speed: "Auto" };
    await new Promise(setImmediate);
    assert.equal(discover.mock.callCount(), 0);
    controls.update({ ...state, starting: true });
    assert.equal(status.text, "$(melopita-bee)");
    controls.update(state);
    assert.equal(status.text, "$(melopita-bee) Melopita (Auto)");
    assert.equal(status.command, "melopita.toggleControls");
    assert.equal(status.tooltip, undefined);
    assert.equal(panels.length, 0);
    commands[status.command]();
    const web = panels[0].webview;
    const nonce = web.html.match(/script-src 'nonce-([a-f0-9]+)'/)[1];
    assert.ok(web.html.includes("style-src 'nonce-" + nonce + "'"));
    for (const [tag, file] of [["style", "controls.css"], ["script", "controls.js"]]) {
        const content = readFileSync(path.resolve(__dirname, "../media", file), "utf8");
        assert.ok(web.html.includes(`<${tag} nonce="${nonce}">${content}</${tag}>`));
    }
    assert.doesNotMatch(web.html, /<link |<script [^>]*src=|unsafe-inline/);
    await web.receive({ action: "ready" });
    assert.equal(messages.at(-1).hooks.codex.action, "Enable all");
    await web.receive({ action: "hooks", key: "codex:stale" });
    assert.equal(enable.mock.callCount(), 0);
    await web.receive({ action: "hooks", key: "codex:seen" });
    assert.equal(enable.mock.callCount(), 1);
    assert.equal(messages.at(-1).hooks.codex.label, "Enabled · 5/5");
    assert.equal(messages.at(-1).cli.action, "Install CLI Globally");
    assert.equal(messages[0].connection, "1/2 folders connected");
    assert.equal(messages[0].editor, false);
    assert.equal(messages[0].terminal, true);
    const markup = web.html.split("<main>")[1].split("</main>")[0];
    assert.deepEqual([...markup.matchAll(/role="tab" id="(\w+)-tab" aria-controls="\1" [^>]+>([^<]+)/g)]
        .map(m => m.slice(1)), [["live", "Live"], ["agents", "Agents"], ["settings", "Settings"]]);
    const [header, live, agents, settings] = markup.split(/<div id="\w+" role="tabpanel"/);
    assert.match(header, /id="test-builds" data-page="settings"/);
    assert.match(live, /data-action="speed"/);
    assert.match(live, /<select id="follow"/);
    assert.match(live, /id="sessions"/);
    assert.match(live, /data-action="map"/);
    assert.doesNotMatch(live, /data-hooks=|id="builds"|role="switch"/);
    assert.doesNotMatch(markup, /All projects|Codex hooks/);
    for (const [id, name] of Object.entries(agentHooks.hookNames)) {
        assert.ok(agents.includes('data-hooks="' + id + '" hidden'));
        assert.ok(agents.includes('<span>' + name + '</span>'));
    }
    assert.match(agents, /data-action="setup"/);
    assert.match(settings, /id="default"/);
    assert.match(settings, /data-action="editor"/);
    assert.match(settings, /data-action="terminal"/);
    assert.match(settings, /data-action="settings"/);
    assert.match(settings, /<dt>Extension<\/dt>/);
    assert.match(settings, /<dt>CLI in use<\/dt>/);
    assert.match(settings, /data-action="check"/);
    assert.match(messages[0].extensionBuild.id, /^[a-f0-9]{8}$/);
    assert.equal(messages[0].speed, "Auto");
    await web.receive({ action: "speed" });
    assert.equal(executed.pop(), "melopita.setSpeed");
    controls.update({ ...state, speed: "20 chars/s" });
    assert.equal(messages.at(-1).speed, "20 chars/s");
    assert.equal(status.text, "$(melopita-bee) Melopita (Auto)");
    assert.match(web.html, /default-src 'none'/);
    assert.equal(messages[0].rows[0].selected, true);
    await web.receive({ action: "follow", key: messages[0].rows[1].key });
    assert.deepEqual(selected, [{ agent: "codex" }]);
    controls.update({ ...state, current: selected[0], name: "Codex", editor: true, connected: 0 });
    assert.equal(status.text, "$(melopita-bee) Melopita (Codex)");
    assert.equal(messages.at(-1).rows[1].selected, true);
    controls.update({ ...state, current: "off", name: "Off" });
    assert.equal(status.text, "$(melopita-bee) Melopita (Off)");
    assert.equal(messages[0].inherited, true);
    assert.equal(messages[0].defaultKey, targetKey("auto"));
    await web.receive({ action: "inherit" });
    assert.deepEqual(selected, [{ agent: "codex" }, undefined]);
    await web.receive({ action: "default", key: messages[0].rows[2].key });
    await web.receive({ action: "default", key: messages[0].rows[1].key });
    assert.deepEqual(updates, [["defaultFollow", "agent:codex", vscode.ConfigurationTarget.Global]]);
    await web.receive({ action: "editor", enabled: true });
    await web.receive({ action: "terminal", enabled: "off" });
    await web.receive({ action: "terminal", enabled: false });
    assert.deepEqual(switches, [["editor", true], ["terminal", false]]);
    assert.deepEqual(messages.at(-1).pending, []);
    web.receive({ action: "workbench.action.closeWindow" });
    assert.deepEqual(executed, []);
    await web.receive({ action: "install" });
    assert.deepEqual(executed, ["melopita.installCli"]);
    inspect.mock.mockImplementation(async () => ({ label: "Global v0.1.4", detail: "Up to date" }));
    // A user refresh that overlaps background discovery must still check hooks.
    const scansBefore = discover.mock.callCount(), checksBefore = hooks.mock.callCount();
    await Promise.all([web.receive({ action: "discover" }), web.receive({ action: "check" })]);
    assert.equal(discover.mock.callCount(), scansBefore + 1);
    assert.equal(hooks.mock.callCount(), checksBefore + 1);
    assert.equal(messages.at(-1).cli.detail, "Up to date");
    await web.receive({ action: "install" });
    assert.deepEqual(executed, ["melopita.installCli"]);

    const inspectOther = t.mock.method(agentHooks, "inspectAgentHooks", async agent =>
        ({ label: "Disabled", action: "Enable all", revision: agent + "-seen" }));
    const enableOther = t.mock.method(agentHooks, "enableAgentHooks", async () => {});
    detected = new Map(["gemini", "antigravity", "claude-code"].map(id => [id, "cli"]));
    await web.receive({ action: "discover" });
    assert.deepEqual(Object.keys(messages.at(-1).hooks), ["antigravity", "claude-code", "gemini"]);
    assert.equal(inspectOther.mock.callCount(), 3);
    await web.receive({ action: "hooks", key: "gemini:antigravity-seen" });
    await web.receive({ action: "hooks", key: "codex:seen" });
    assert.equal(enableOther.mock.callCount(), 0);
    assert.equal(enable.mock.callCount(), 1);
    await web.receive({ action: "hooks", key: "gemini:gemini-seen" });
    assert.deepEqual(enableOther.mock.calls[0].arguments, ["gemini", "gemini-seen"]);
    assert.equal(inspectOther.mock.callCount(), 6);
    detected = new Map();
    await web.receive({ action: "discover" });
    assert.deepEqual(messages.at(-1).hooks, {});
    assert.deepEqual(messages.at(-1).rows.map(row => row.disabled), [false, true, true]);
    await web.receive({ action: "follow", key: messages[0].rows[2].key });
    await web.receive({ action: "default", key: messages[0].rows[1].key });
    assert.equal(selected.length, 2);
    assert.equal(updates.length, 1);
    detected = new Map([["codex", "cli"]]);
    terminal();
    await new Promise(setImmediate);
    assert.deepEqual(messages.at(-1).rows.map(row => row.disabled), [false, false, false]);
    detected = undefined;
    focus({ focused: true });
    await new Promise(setImmediate);
    assert.equal(messages.at(-1).discoveryFailed, true);
    assert.equal(messages.at(-1).rows[1].disabled, true);
    const scans = discover.mock.callCount();
    panels[0].visible = false;
    await web.receive({ action: "discover" });
    terminal();
    assert.equal(discover.mock.callCount(), scans);
    panels[0].visible = true;
    commands["melopita.showControls"]();
    assert.equal(panels.length, 1);
    assert.equal(panels[0].reveal.mock.callCount(), 1);
    panels[0].dispose();
    commands["melopita.showControls"]();
    assert.equal(panels.length, 2);
    // A second click on the status item closes a visible panel and a third opens it again.
    let closed = 0;
    const dispose = panels[1].dispose;
    panels[1].dispose = () => { closed++; dispose(); };
    commands[status.command]();
    assert.equal(closed, 1);
    assert.equal(panels.length, 2);
    commands[status.command]();
    assert.equal(panels.length, 3);
    // Hidden behind another tab: bring it forward instead of closing it.
    panels[2].visible = false;
    commands[status.command]();
    assert.equal(panels.length, 3);
    assert.equal(panels[2].reveal.mock.callCount(), 1);
});

test("restoring controls reuses the saved split and gets live state on every reveal", async t => {
    const disposable = { dispose() {} }, messages = [];
    let restore, receive, visibility;
    const view = {
        visible: true, viewColumn: 2, reveal: t.mock.fn(),
        onDidChangeViewState(fn) { visibility = fn; return disposable; },
        onDidDispose(fn) { this.dispose = fn; },
        webview: {
            onDidReceiveMessage(fn) { receive = fn; return disposable; },
            postMessage(message) { messages.push(message); }
        }
    };
    vscode.commands = {
        registerCommand(id, callback) { this[id] = callback; return disposable; },
        executeCommand: t.mock.fn()
    };
    vscode.window = {
        registerWebviewPanelSerializer(type, serializer) {
            assert.equal(type, "melopita.controls");
            restore = serializer.deserializeWebviewPanel;
            return disposable;
        },
        tabGroups: { all: [{ viewColumn: 1 }, { viewColumn: 2 }], activeTabGroup: { viewColumn: 2 } },
        onDidChangeWindowState: () => disposable, onDidEndTerminalShellExecution: () => disposable
    };
    t.mock.method(Controls.prototype, "checkCli", () => {});
    t.mock.method(cliStatus, "discoverAgents", async () => new Map());
    const controls = new Controls({ extension: { packageJSON: { version: "1" } }, extensionUri: "root", extensionPath: "test", subscriptions: [], globalState: memory() },
        () => [], () => {}, { ready() {}, notify() {} }, () => {});
    t.after(() => view.dispose());
    const state = { connected: 1, folders: 1, current: "auto", defaultTarget: "auto", speed: "Auto" };
    controls.update(state);
    await restore(view, {});
    assert.deepEqual(view.webview.options, { enableScripts: true, localResourceRoots: [] });
    assert.match(view.webview.html, /vscode\.setState\(/);
    assert.match(view.webview.html, /Typing speed/);
    await receive({ action: "ready", width: 650 });
    assert.equal(messages.at(-1).speed, "Auto");
    assert.equal(vscode.commands.executeCommand.mock.callCount(), 0);
    assert.equal(controls.editorColumn, 1);
    view.visible = false;
    controls.update({ ...state, speed: "40 chars/s" });
    assert.equal(messages.at(-1).speed, "Auto");
    view.visible = true;
    visibility();
    assert.equal(messages.at(-1).speed, "40 chars/s");
    const cli = { label: "Global v1.0.0", build: { channel: "Test", id: "0123abcd" } };
    controls.cli = cli;
    controls.update(state);
    assert.equal(messages.at(-1).listener, undefined);
    controls.cli = { ...cli, build: { channel: "Test", id: "7b2c7d8f" } };
    controls.update(state);
    assert.deepEqual(messages.at(-1).listener, cli);
    controls.update({ ...state, connected: 0 });
    controls.update(state);
    assert.equal(messages.at(-1).listener, undefined);
    const duplicate = { dispose: t.mock.fn() };
    await restore(duplicate, {});
    assert.equal(duplicate.dispose.mock.callCount(), 1);
    vscode.commands["melopita.showControls"]();
    assert.equal(view.reveal.mock.callCount(), 1);
});

test("a panel that splits a single editor opens narrow, once", async t => {
    const layouts = [], groups = [{ viewColumn: 1 }];
    vscode.commands = {
        registerCommand(id, callback) { this[id] = callback; return { dispose() {} }; },
        executeCommand(id, layout) { if (id === "vscode.setEditorLayout") layouts.push(layout); }
    };
    let receive;
    vscode.window = {
        registerWebviewPanelSerializer: () => ({ dispose() {} }),
        onDidChangeWindowState: () => ({ dispose() {} }),
        onDidEndTerminalShellExecution: () => ({ dispose() {} }),
        createStatusBarItem: () => ({ show() {} }),
        tabGroups: { get all() { return groups; }, activeTabGroup: groups[0] },
        createWebviewPanel() {
            setImmediate(() => groups.push({ viewColumn: 2 }));
            return { visible: true, viewColumn: 2, onDidChangeViewState: () => ({ dispose() {} }), onDidDispose() {},
                webview: { asWebviewUri: uri => uri, onDidReceiveMessage(fn) { receive = fn; return { dispose() {} }; }, postMessage() {} } };
        }
    };
    t.mock.method(Controls.prototype, "checkCli", () => {});
    t.mock.method(cliStatus, "discoverAgents", async () => new Map());
    const controls = new Controls({ extension: { packageJSON: { version: "1" } }, extensionUri: "root", extensionPath: "test", subscriptions: [], globalState: memory() },
        () => [], () => {}, { ready() {}, notify() {} }, () => {});
    vscode.commands["melopita.toggleControls"]();
    await new Promise(setImmediate);
    receive({ action: "ready", width: 600 });
    receive({ action: "ready", width: 600 });
    assert.deepEqual(layouts, [{ orientation: 0, groups: [{ size: 1200 - panelWidth }, { size: panelWidth }] }]);
    await narrowPanel(panelWidth);
    await narrowPanel("wide");
    assert.equal(layouts.length, 1);
    vscode.window.tabGroups.activeTabGroup = groups[1];
    assert.equal(controls.editorColumn, 1);
});

test("live files avoid the Melopita split after focus changes, moves and closing the original editor", () => {
    const controls = Object.create(Controls.prototype);
    const first = { viewColumn: 1 }, source = { viewColumn: 2 }, panel = { viewColumn: 3 };
    const tabs = { activeTabGroup: panel, all: [first, source, panel] };
    vscode.window = { tabGroups: tabs };
    assert.equal(controls.editorColumn, undefined);
    controls.sourceGroup = source;
    controls.view = { viewColumn: 3 };
    assert.equal(controls.editorColumn, 2);
    tabs.activeTabGroup = first;
    assert.equal(controls.editorColumn, 1);
    tabs.activeTabGroup = panel;
    panel.viewColumn = controls.view.viewColumn = 1;
    first.viewColumn = 2;
    source.viewColumn = 3;
    assert.equal(controls.editorColumn, 3);
    tabs.all = [panel, first];
    assert.equal(controls.editorColumn, 2);
    tabs.all = [panel];
    assert.equal(controls.editorColumn, vscode.ViewColumn.Beside);
});

test("either Gemini application enables the same follow target", () => {
    const choices = [{ label: "Gemini", target: { agent: "gemini" } }];
    for (const app of ["gemini", "antigravity"]) {
        assert.equal(controlRows(choices, "off", new Set([app]))[0].disabled, false);
    }
    assert.equal(controlRows(choices, "off", new Set(["codex"]))[0].disabled, true);
});

test("the compact session list keeps active and selected threads with their parents", () => {
    const groups = Array.from({ length: 6 }, (_, index) => {
        const target = { agent: "codex", session: String(index) };
        return [
            { label: "Session " + index, target },
            { label: (index === 4 ? "$(circle-filled) " : "") + "Worker " + index,
                target: { ...target, subagent: "child" } }
        ];
    });
    const rows = controlRows([{ label: "Auto", target: "auto" }, ...groups.flat()],
        groups[5][1].target, new Set(["codex"]));
    const sessions = recentSessions(rows);
    assert.equal(sessions.length, 12);
    assert.deepEqual(sessions.filter(row => row.older).map(row => row.label), ["Session 3", "Worker 3"]);
    assert.deepEqual(sessions.map(row => row.key), rows.slice(1).map(row => row.key));
    assert.deepEqual(recentSessions([]), []);
});

test("panel distinguishes a whole session, its active child and a custom provider", () => {
    const target = { agent: "custom", session: "id" };
    const child = { ...target, subagent: "child" };
    const rows = controlRows([
        { label: "$(account) custom", target: { agent: "custom" } }, { label: "Sessions" },
        { label: "$(circle-outline) custom · Session", target },
        { label: " $(arrow-small-right) $(circle-filled) Worker", description: "Current · file.ts", target: child }
    ], child);
    assert.deepEqual(rows.map(r => [r.label, r.session, r.child, r.active, r.selected]), [
        ["custom", false, false, false, false], ["custom · Session", true, false, false, false],
        ["Worker", true, true, true, true]
    ]);
    assert.equal(rows[2].detail, "file.ts");
});

test("selection resolves the displayed key against the current list and ignores stale or arbitrary keys", async () => {
    const selected = [];
    const a = { agent: "codex", session: "a" }, b = { agent: "codex", session: "b" };
    const controls = Object.create(Controls.prototype);
    controls.agents = new Set(["codex"]);
    controls.select = target => selected.push(target);
    controls.choices = () => [{ target: b }, { target: a }];
    await controls.followKey(targetKey(a));
    controls.choices = () => [{ target: b }];
    await controls.followKey(targetKey(a));
    await controls.followKey("workbench.action.closeWindow");
    assert.deepEqual(selected, [a]);
});
