const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { groupCommit } = require("../out/group-git");

test("a group gets the commit that changed every file to its recorded contents", async () => {
    const files = ["a.ts", "b.ts"].map(name => ({
        repo: "/project", name, base: "before", digest: createHash("sha256").update(name + "\n").digest("hex")
    }));
    const readGit = async (_repo, command, ...args) => {
        switch (command) {
            case "log":
                assert.ok(args.includes("before..HEAD"));
                return "partial\ndifferent\nmatched\n";
            case "diff-tree": return args.at(-1) === "partial" ? "a.ts\0" : "a.ts\0b.ts\0";
            case "cat-file": {
                const [commit, name] = args.at(-1).split(":");
                return commit === "different" && name === "b.ts" ? "other" : name + "\r\n";
            }
            default: throw Error(command);
        }
    };
    assert.equal(await groupCommit(files, readGit), "matched");
    const historyReads = [];
    const emptyHistory = async (_repo, command) => {
        historyReads.push(command);
        return "";
    };
    assert.equal(await groupCommit(files, emptyHistory), undefined);
    assert.deepEqual(historyReads, ["log"]);
    files[1].repo = "/other";
    assert.equal(await groupCommit(files, readGit), undefined);
});

test("Last AI Changes scopes stored groups, mixed edits and the last badge to open folders", async t => {
    const Module = require("node:module");
    const path = require("node:path");
    const { fileURLToPath, pathToFileURL } = require("node:url");
    const first = path.resolve("app"), second = path.resolve("app-other");
    const folder = fsPath => ({ uri: { scheme: "file", fsPath } });
    const entry = root => ({ uri: pathToFileURL(path.join(root, "index.ts")).href, line: 0 });
    const local = entry(first), other = entry(second);
    const history = [
        { id: "foreign", title: "Other project", files: [other], structure: { summary: "Added module", lines: ["Added module"] } },
        { id: "empty", title: "No changes", files: [] },
        { id: "both", title: "Both", agent: "Codex", files: [local, other] }
    ];
    let updateFolders;
    const commands = {}, picker = { onDidAccept() {}, onDidHide() {}, show() {} };
    const vscode = {
        EventEmitter: class { fire() {} },
        Uri: { parse: uri => ({ scheme: "file", fsPath: fileURLToPath(uri) }) },
        TreeItem: class { constructor(label) { this.label = label; } },
        ThemeIcon: class {}, TreeItemCollapsibleState: { Collapsed: 1 },
        workspace: { workspaceFolders: [folder(first)], onDidChangeWorkspaceFolders(fn) { updateFolders = fn; } },
        window: {
            createTreeView: () => ({ onDidChangeVisibility() {} }), onDidChangeWindowState() {},
            createQuickPick: () => picker
        },
        commands: { registerCommand: (id, fn) => { commands[id] = fn; }, async executeCommand() {} }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? vscode : load.call(this, id, ...args);
    });
    const { Groups } = require("../out/groups");
    mock.mock.restore();
    const tree = new Groups({ get: (key, fallback) => key === "modificationGroups.v1" ? history : fallback, update() {} }, () => 1);
    const ids = () => tree.getChildren().map(group => group.id);
    assert.deepEqual(ids(), ["both"]);
    assert.deepEqual(tree.getChildren(history[2]), [local]);
    assert.equal(tree.getTreeItem(history[2]).label, "(last) Both");
    assert.equal(tree.getTreeItem(history[2]).description, "Codex · 1 file");
    const shown = [];
    vscode.Range = class {};
    vscode.workspace.openTextDocument = async uri => ({ uri, lineCount: 1, lineAt: () => ({ range: { start: 0 } }) });
    vscode.window.showTextDocument = (doc, opts) => shown.push([doc.uri.fsPath, opts.viewColumn]);
    await tree.open(other);
    await tree.open(local);
    assert.deepEqual(shown, [[path.join(first, "index.ts"), 1]]);
    tree.record("outside", "Wrong window", "Codex", other);
    tree.record("both", "Outside follow-up", "Codex", other);
    assert.equal(history[2].title, "Both");
    vscode.workspace.workspaceFolders = [];
    updateFolders();
    assert.deepEqual(ids(), []);
    vscode.workspace.workspaceFolders = [folder(first), folder(second)];
    updateFolders();
    assert.deepEqual(ids(), ["foreign", "both"]);
    assert.deepEqual(tree.getChildren(history[2]), [local, other]);
    assert.equal(tree.getTreeItem(history[2]).description, "Codex · 2 files");
    assert.equal(tree.getChildren(history[0])[0].kind, "structure");
    assert.equal(tree.getTreeItem(history[0]).description, "1 file");
    assert.equal(tree.getTreeItem(history[0]).label, "(last) Other project");
    history.push({ id: "bare", title: "No agent", files: [local, other, other] });
    vscode.workspace.workspaceFolders = [folder(first)];
    updateFolders();
    tree.onDidChangeTreeData = () => ({ dispose() {} });
    vscode.workspace.asRelativePath = uri => uri.fsPath;
    commands["melopita.browseGroups"]();
    const rows = () => picker.items.map(row => [row.label, row.description]);
    assert.deepEqual(rows(), [["$(chevron-right) (last) Both", "Codex · 1 file"], ["$(chevron-right) No agent", "1 file"]]);
});

function agentFilter(t, groups) {
    const Module = require("node:module");
    const path = require("node:path");
    const { fileURLToPath, pathToFileURL } = require("node:url");
    const root = path.resolve("app");
    const entry = name => ({ uri: pathToFileURL(path.join(root, name)).href, line: 0 });
    const commands = {}, context = {}, pickers = [], messages = [], view = { onDidChangeVisibility() {} };
    const state = new Map([["modificationGroups.v1", groups.map(group => ({ files: [entry(group.id + ".ts")], ...group }))]]);
    const vscode = {
        EventEmitter: class {
            listeners = new Set();
            event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
            fire() { for (const fn of this.listeners) fn(); }
        },
        Uri: { parse: uri => ({ scheme: "file", fsPath: fileURLToPath(uri), toString: () => uri }) },
        TreeItem: class { constructor(label) { this.label = label; } },
        ThemeIcon: class {}, TreeItemCollapsibleState: { Collapsed: 1 }, TabInputText: class { constructor(uri) { this.uri = uri; } },
        workspace: {
            workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }], onDidChangeWorkspaceFolders() {},
            getWorkspaceFolder: () => ({}), asRelativePath: uri => path.basename(uri.fsPath)
        },
        window: {
            createTreeView: () => view, onDidChangeWindowState() {},
            createQuickPick() {
                const picker = {
                    show() {}, dispose() {}, hide() { this.hidden(); },
                    onDidAccept(fn) { this.accept = fn; }, onDidHide(fn) { this.hidden = fn; },
                    onDidChangeSelection(fn) { this.changed = fn; },
                    // Like VS Code, report every ticked row after each click.
                    tick(...labels) {
                        this.selectedItems = this.items.filter(row => labels.includes(row.label) !== this.selectedItems.includes(row));
                        this.changed(this.selectedItems);
                    },
                    ticked() { return this.selectedItems.map(row => row.label); }
                };
                pickers.push(picker);
                return picker;
            },
            async showInformationMessage(...args) { messages.push(args); return args[1]; }
        },
        commands: {
            registerCommand: (id, fn) => { commands[id] = fn; },
            async executeCommand(id, key, value) { assert.equal(id, "setContext"); context[key] = value; }
        }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? vscode : load.call(this, id, ...args);
    });
    delete require.cache[require.resolve("../out/groups")];
    const { Groups } = require("../out/groups");
    mock.mock.restore();
    const memento = {
        get: (key, fallback) => state.has(key) ? structuredClone(state.get(key)) : fallback,
        async update(key, value) { if (value === undefined) state.delete(key); else state.set(key, structuredClone(value)); }
    };
    const open = () => {
        const tree = new Groups(memento, () => 1);
        return { tree, ids: () => tree.getChildren().map(group => group.id) };
    };
    const run = id => { commands[id](); return pickers.at(-1); };
    const choose = (...labels) => { const picker = run("melopita.filterGroups"); picker.tick(...labels); picker.accept(); };
    return { vscode, view, context, state, messages, entry, open, run, choose };
}
const recorded = [
    { id: "c2", title: "Cart", agent: "Claude Code" },
    { id: "x2", title: "Totals", agent: "Codex", structure: { summary: "+1 route", lines: ["+ route"] } },
    { id: "d1", title: "Desktop", agent: "Codex Desktop" },
    { id: "old", title: "Before agents were recorded" },
    { id: "x1", title: "Checkout", agent: "Codex" }
];

test("the agent filter applies to the tree and the picker, survives a reload and keeps the full history", async t => {
    const { view, context, state, entry, open, run, choose } = agentFilter(t, recorded);
    let { tree, ids } = open();
    const everything = ["c2", "x2", "d1", "old", "x1"];
    assert.deepEqual(ids(), everything);
    assert.equal(view.description, "");
    assert.equal(context["melopita.groupsFiltered"], false);

    choose("Codex");
    assert.deepEqual(ids(), ["x2", "x1"]);
    assert.equal(view.description, "Codex");
    assert.equal(context["melopita.groupsFiltered"], true);
    const [group] = tree.getChildren();
    assert.deepEqual(tree.getChildren(group).map(node => node.kind ?? node.uri), ["structure", entry("x2.ts").uri]);
    assert.equal(tree.getTreeItem(group).label, "Totals", "(last) still means the newest change of any agent");
    const browser = run("melopita.browseGroups");
    const labels = () => browser.items.map(row => row.label);
    assert.equal(browser.title, "Melopita · Codex");
    assert.deepEqual(labels(), ["$(chevron-right) Totals", "$(chevron-right) Checkout"]);

    tree.record("c3", "Hidden", "Claude Code", entry("c3.ts"));
    tree.record("x3", "Shown", "Codex", entry("x3.ts"));
    assert.deepEqual(ids(), ["x3", "x2", "x1"]);
    assert.deepEqual(labels(), ["$(chevron-right) (last) Shown", "$(chevron-right) Totals", "$(chevron-right) Checkout"]);
    assert.deepEqual(tree.withStructure(), []);

    ({ tree, ids } = open());
    assert.deepEqual(ids(), ["x3", "x2", "x1"]);
    assert.equal(view.description, "Codex");

    choose("Claude Code");
    assert.deepEqual(ids(), ["x3", "c3", "c2", "x2", "x1"]);
    assert.equal(view.description, "Claude Code, Codex");
    choose("All agents");
    assert.deepEqual(ids(), ["x3", "c3", ...everything]);
    assert.equal(view.description, "");
    assert.equal(context["melopita.groupsFiltered"], false);
    assert.deepEqual([...state.keys()], ["modificationGroups.v1"]);
});

test("All agents and a choice of agents exclude each other in the filter", t => {
    const { open, run } = agentFilter(t, recorded);
    const { ids } = open();
    const picker = run("melopita.filterGroups");
    assert.deepEqual(picker.items.map(row => row.label), ["All agents", "Claude Code", "Codex", "Codex Desktop"]);
    assert.deepEqual(picker.ticked(), ["All agents"]);
    picker.tick("Codex");
    assert.deepEqual(picker.ticked(), ["Codex"]);
    picker.tick("Codex Desktop");
    assert.deepEqual(picker.ticked(), ["Codex", "Codex Desktop"]);
    picker.tick("All agents");
    assert.deepEqual(picker.ticked(), ["All agents"]);
    picker.tick("Claude Code");
    assert.equal(ids().length, 5, "nothing changes until the choice is confirmed");
    picker.tick("Claude Code");
    picker.accept();
    assert.equal(ids().length, 5, "confirming without a tick shows every group");
});

test("a filter without matches can be cleared from the picker", t => {
    const { state, context, open, run } = agentFilter(t, recorded);
    state.set("modificationGroups.agents", ["Gemini"]);
    const { ids } = open();
    assert.deepEqual(ids(), []);
    assert.equal(context["melopita.groupsFiltered"], true);
    const filter = run("melopita.filterGroups");
    assert.deepEqual(filter.ticked(), ["Gemini"], "an agent without groups can still be unticked");
    const picker = run("melopita.browseGroups");
    assert.equal(picker.placeholder, "No changes from Gemini");
    assert.equal(picker.items.length, 1);
    picker.selectedItems = picker.items;
    picker.accept();
    assert.equal(picker.items.length, 5);
    assert.equal(picker.title, "Melopita");
    assert.equal(ids().length, 5);
});

test("tabs collected while a filter is active can be shown at once", async t => {
    const { vscode, messages, entry, open, choose } = agentFilter(t, recorded);
    const { tree, ids } = open();
    const tab = { input: new vscode.TabInputText(vscode.Uri.parse(entry("cart.ts").uri)) };
    vscode.window.tabGroups = { all: [{ tabs: [tab] }], async close() {} };
    vscode.window.showQuickPick = async picks => picks;
    vscode.window.showInputBox = async () => "Checkout review";
    await tree.collect();
    assert.equal(messages.length, 0);
    choose("Codex");
    await tree.collect();
    assert.deepEqual(messages, [['The agent filter hides "Checkout review".', "Show All Agents"]]);
    assert.equal(ids().length, 7);
});
