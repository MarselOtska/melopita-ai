const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const clients = require("../out/local-clients");
const { contributes } = require("../package.json");

function setup(t) {
    const notices = [], errors = [], toasts = [];
    const clipboard = [], commands = [], menu = [], handlers = {}, contexts = {};
    const selection = { start: { line: 3, character: 0 }, end: { line: 4, character: 0 }, isEqual: s => s === selection };
    const editor = { selection, selections: [selection], document: {
        uri: { scheme: "file", fsPath: "/project/controls.css" }, version: 1, getText: s => s === selection ? "a & b\r\n" : "👋"
    } };
    const vscode = {
        ProgressLocation: { Notification: 15 },
        workspace: { isTrusted: true },
        extensions: { getExtension: () => ({ isActive: false }), onDidChange() {} },
        window: {
            activeTextEditor: editor, showInformationMessage(message) { notices.push(message); },
            showErrorMessage(message) { errors.push(message); },
            withProgress(options, run) {
                const done = run();
                toasts.push({ options, done });
                return done;
            },
            onDidStartTerminalShellExecution(fn) { handlers.start = fn; },
            onDidEndTerminalShellExecution(fn) { handlers.end = fn; }, onDidCloseTerminal() {},
            showQuickPick(items) { menu.push(items.map(i => i.label)); return handlers.choose?.(items); }
        },
        commands: {
            registerCommand(id, run) { handlers[id] = run; },
            getCommands: async () => ["antigravity.toggleChatFocus"],
            executeCommand(id, key, value) {
                if (id === "setContext") contexts[key] = value;
                else commands.push(id);
            }
        },
        env: { clipboard: { writeText(text) { clipboard.push(text); } } }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? vscode : load.call(this, id, ...args);
    });
    delete require.cache[require.resolve("../out/send-to")];
    const { registerSendTo } = require("../out/send-to");
    mock.mock.restore();
    const discover = t.mock.method(clients, "localClients", async () => [
        { agent: "claude-code", kind: "CLI" }, { agent: "codex", kind: "Desktop", running: true }
    ]);
    registerSendTo({ subscriptions: [] });
    return { clipboard, commands, menu, handlers, contexts, editor, vscode, discover, notices, errors, toasts };
}

test("all desktop targets copy once, stay in the IDE and dismiss the notification after three seconds", async t => {
    const { handlers, clipboard, commands, notices, toasts, vscode } = setup(t);
    const timers = [];
    t.mock.method(global, "setTimeout", (resolve, ms) => timers.push({ resolve, ms }));
    for (const id of ["codexDesktop", "claudeDesktop", "antigravityDesktop"]) {
        await handlers["melopita.sendTo." + id]();
        assert.equal(clipboard.at(-1), "/project/controls.css#L4-L4 (4:1–5:1)\na & b\r\n");
        const { options, done } = toasts.at(-1);
        assert.equal(options.location, vscode.ProgressLocation.Notification);
        assert.equal(options.title, "Selection copied to clipboard.");
        assert.equal(timers.at(-1).ms, 3000);
        timers.at(-1).resolve();
        await done;
    }
    assert.equal(clipboard.length, 3);
    assert.equal(toasts.length, 3);
    assert.deepEqual(commands, []);
    assert.deepEqual(notices, []);
});

test("desktop copy failures show an error without a success notification", async t => {
    const { handlers, vscode, errors, toasts } = setup(t);
    vscode.env.clipboard.writeText = async () => { throw new Error("clipboard busy"); };
    await handlers["melopita.sendTo.codexDesktop"]();
    assert.equal(errors.length, 1);
    assert.deepEqual(toasts, []);
});

test("Send to submenu runs native IDE actions without waiting for desktop discovery or opening a picker", async t => {
    const { handlers, menu, commands, clipboard, contexts, discover } = setup(t);
    const parent = contributes.menus["editor/context"].find(i => i.submenu === "melopita.sendToMenu");
    assert.match(parent.when, /editorHasSelection/);
    for (const { command, when } of contributes.menus[parent.submenu]) {
        assert.equal(typeof handlers[command], "function");
        assert.equal(when, command);
        assert.ok(contributes.commands.some(c => c.command === command));
    }
    await handlers["melopita.sendTo.codex"]();
    await handlers["melopita.sendTo.claude"]();
    await handlers["melopita.sendTo.antigravity"]();
    assert.deepEqual(commands, ["chatgpt.addToThread", "claude-vscode.insertAtMention", "antigravity.toggleChatFocus"]);
    assert.equal(contexts["melopita.sendTo.codexDesktop"], true);
    assert.equal(discover.mock.callCount(), 1);
    assert.deepEqual(menu, []);
    assert.deepEqual(clipboard, []);
});

test("palette cancellation, version changes and desktop choices preserve the original selection", async t => {
    const { handlers, menu, editor, commands, clipboard } = setup(t);
    const send = handlers["melopita.sendTo"];
    await send();
    assert.deepEqual(clipboard, []);
    assert.deepEqual(commands, []);
    handlers.choose = items => { editor.document.version++; return items[0]; };
    await send();
    handlers.choose = items => items.find(i => i.target === "codexDesktop");
    await send();
    assert.ok(menu.at(-1).includes("Codex · Desktop"));
    assert.deepEqual(commands, []);
    assert.equal(clipboard.length, 2);
    assert.equal(clipboard[0], "/project/controls.css#L4-L4 (4:1–5:1)\na & b\r\n");
    assert.equal(clipboard[1], clipboard[0]);
});

test("untrusted and empty selections do nothing, dirty and multiple selections retain exact text", async t => {
    const { handlers, vscode, editor, commands, clipboard } = setup(t);
    const send = handlers["melopita.sendTo.codex"];
    vscode.workspace.isTrusted = false;
    await send();
    vscode.workspace.isTrusted = true;
    editor.selections = [{ isEmpty: true }];
    await send();
    assert.deepEqual(clipboard, []);
    editor.selections = [editor.selection];
    editor.document.isDirty = true;
    await send();
    editor.document.isDirty = false;
    editor.selections.push({ start: { line: 7, character: 2 }, end: { line: 7, character: 4 } });
    await send();
    assert.deepEqual(commands, []);
    assert.equal(clipboard.length, 2);
    assert.ok(clipboard[1].startsWith(clipboard[0]));
    assert.match(clipboard[1], /#L8-L8 \(8:3–8:5\)\n👋$/);
});

test("CLI submenu tracks live terminals and only focuses the chosen one", async t => {
    const { handlers, contexts, clipboard } = setup(t);
    const focused = [];
    const start = name => ({ terminal: { name, show: () => focused.push(name) }, execution: { commandLine: { value: "codex" } } });
    const first = start("one"), second = start("two");
    handlers.start(first);
    handlers.start(second);
    assert.equal(contexts["melopita.sendTo.codexCli"], true);
    await handlers["melopita.sendTo.codexCli"]();
    assert.deepEqual(clipboard, []);
    handlers.choose = items => items[1];
    await handlers["melopita.sendTo.codexCli"]();
    assert.deepEqual(focused, ["two"]);
    handlers.end(second);
    handlers.end(first);
    assert.equal(contexts["melopita.sendTo.codexCli"], false);
});
