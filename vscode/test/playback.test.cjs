const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

test("the speed control switches modes without changing scope or the followed agent", async () => {
    const commands = {}, buttons = [], writes = [];
    let change, choice, input, workspaceValue;
    const settings = { charactersPerSecond: 25, maxSecondsPerEdit: null };
    const disposable = { dispose() {} };
    const subscribe = () => disposable;
    const vscode = {
        ConfigurationTarget: { Global: 1, Workspace: 2 },
        StatusBarAlignment: { Right: 2 }, ThemeColor: class {}, EventEmitter: class { dispose() {} },
        commands: { registerCommand(name, fn) { commands[name] = fn; return disposable; } },
        workspace: {
            registerTextDocumentContentProvider: subscribe, onDidChangeTextDocument: subscribe, onDidCloseTextDocument: subscribe,
            onDidChangeConfiguration(fn) { change = fn; return disposable; },
            getConfiguration: () => ({
                get: key => settings[key],
                inspect: () => ({ workspaceValue }),
                update(key, value, target) {
                    writes.push([key, value, target]);
                    settings[key] = value;
                    change({ affectsConfiguration: section => section === "melopita." + key });
                }
            })
        },
        window: {
            createTextEditorDecorationType: subscribe, onDidChangeVisibleTextEditors: subscribe,
            createStatusBarItem() { const button = { ...disposable, hide() {} }; buttons.push(button); return button; },
            showQuickPick: items => items[choice],
            showInputBox({ validateInput }) {
                for (const invalid of ["", "0", "1.5", "501"]) assert.ok(validateInput(invalid));
                for (const valid of ["1", "500"]) assert.equal(validateInput(valid), undefined);
                return input;
            }
        }
    };
    const load = Module._load;
    let playback;
    try {
        Module._load = function(id, ...args) { return id === "vscode" ? vscode : load.call(this, id, ...args); };
        const { Playback } = require("../out/playback");
        playback = new Playback({}, () => undefined);
    } finally { Module._load = load; }

    const choose = commands[buttons[0].command];
    assert.equal(playback.speedLabel, "25 chars/s");
    await choose(); // Cancel the picker.
    choice = 0;
    await choose();
    assert.equal(playback.speedLabel, "Auto");
    workspaceValue = "auto";
    choice = 1;
    await choose(); // Cancel manual entry.
    input = "12";
    await choose();
    assert.equal(playback.speedLabel, "12 chars/s");
    assert.deepEqual(writes, [["charactersPerSecond", "auto", 1], ["charactersPerSecond", 12, 2]]);
    playback.dispose();
});
