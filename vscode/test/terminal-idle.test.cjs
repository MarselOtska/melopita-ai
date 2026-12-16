const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

function fixture(t, index = 1, check = async () => true) {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const tabs = [];
    const event = () => {
        const callbacks = new Set();
        const listen = fn => { callbacks.add(fn); return { dispose() { callbacks.delete(fn); } }; };
        listen.fire = e => { for (const fn of [...callbacks]) fn(e); };
        return listen;
    };
    const start = event(), end = event(), close = event(), config = event(), active = event();
    let minutes = 5, pending;
    const window = {
        onDidStartTerminalShellExecution: start, onDidEndTerminalShellExecution: end,
        onDidCloseTerminal: close, onDidChangeActiveTerminal: active,
        createTerminal() {
            const tab = { show() {}, dispose() { this.closed = true; close.fire(this); },
                shellIntegration: { executeCommand(command) {
                    const execution = { async *read() {} };
                    queueMicrotask(() => {
                        start.fire({ terminal: tab, execution });
                        const finish = () => end.fire({ terminal: tab, execution, exitCode: 0 });
                        if (command === "long") pending = finish;
                        else finish();
                    });
                    return execution;
                } } };
            tabs.push(tab);
            return tab;
        }
    };
    const vscode = { window, workspace: { isTrusted: true, onDidChangeConfiguration: config,
        getConfiguration: () => ({ get: () => minutes }) },
        ThemeColor: class {}, ThemeIcon: class {}, TerminalLocation: { Panel: 1 } };
    const load = Module._load;
    let slot;
    try {
        Module._load = function(id, ...args) {
            if (id === "vscode") return vscode;
            if (id === "./terminal-activity") return {
                safeToClose: check, jobDirectory() {}, removeJobDirectory() {}
            };
            return load.call(this, id, ...args);
        };
        delete require.cache[require.resolve("../out/terminal")];
        const { AgentTerminal } = require("../out/terminal");
        slot = new AgentTerminal("root", "codex", index);
    } finally { Module._load = load; }
    t.after(() => slot.dispose());
    const run = (id, command = "echo") => slot.run(command, async reply => {
        assert.equal(reply.error, undefined);
    }, id);
    return { tabs, run, end: id => slot.endSession(id), finish: () => pending(),
        async tick(ms) { t.mock.timers.tick(ms); await new Promise(setImmediate); },
        configure(n) { minutes = n; config.fire({ affectsConfiguration: () => true }); },
        select(tab) { window.activeTerminal = tab; active.fire(tab); },
        manual() {
            const e = { terminal: tabs.at(-1), execution: {} };
            start.fire(e); end.fire(e);
        }
    };
}

test("the primary and a manually used extra keep their shells", async t => {
    for (const index of [0, 1]) await t.test("tab " + index, async t => {
        const f = fixture(t, index);
        await f.run("a");
        if (index) f.manual();
        f.end("a");
        await f.tick(3600000);
        assert.ok(!f.tabs[0].closed);
    });
});

test("an idle shared tab waits for every session and a running command", async t => {
    const f = fixture(t);
    await f.run("one");
    await f.run("two");
    f.end("one");
    await f.tick(1000);
    assert.ok(!f.tabs[0].closed);
    const job = f.run("two", "long");
    await new Promise(setImmediate);
    f.end("two");
    await f.tick(600000);
    assert.ok(!f.tabs[0].closed);
    f.finish();
    await job;
    await f.tick(1);
    assert.ok(f.tabs[0].closed);
    await f.run("three");
    assert.equal(f.tabs.length, 2);
});

test("an unknown owner uses the idle timeout and reuse resets it", async t => {
    const f = fixture(t);
    await f.run();
    await f.tick(200000);
    await f.run("a");
    f.end("a");
    await f.tick(299999);
    assert.ok(!f.tabs[0].closed);
    await f.tick(1);
    assert.ok(f.tabs[0].closed);
});

test("an invalid setting never becomes an immediate timeout", async t => {
    const f = fixture(t);
    f.configure("invalid");
    await f.run();
    await f.tick(600000);
    assert.ok(!f.tabs[0].closed);
});

test("disable, minimum and an active tab are respected even after a setting change", async t => {
    const f = fixture(t);
    await f.run("x");
    f.configure(null);
    f.end("x");
    await f.tick(600000);
    assert.ok(!f.tabs[0].closed);
    await f.run();
    f.configure(1);
    await f.tick(179999);
    assert.ok(!f.tabs[0].closed);
    f.select(f.tabs[0]);
    await f.tick(1);
    assert.ok(!f.tabs[0].closed);
    f.select(undefined);
    await f.tick(1);
    assert.ok(f.tabs[0].closed);
});

test("a busy or unknown shell gets the full configured retry interval even after session end", async t => {
    let checks = 0;
    const f = fixture(t, 1, async () => ++checks === 3);
    f.configure(7);
    await f.run("a");
    f.end("a");
    await f.tick(1);
    assert.equal(checks, 1);
    f.select(undefined);
    await f.tick(419999);
    assert.equal(checks, 1);
    await f.tick(1);
    assert.equal(checks, 2);
    assert.ok(!f.tabs[0].closed);
    await f.tick(420000);
    assert.ok(f.tabs[0].closed);
});

test("reusing a tab while checking its processes invalidates the result", async t => {
    let finish;
    const f = fixture(t, 1, () => new Promise(resolve => { finish = resolve; }));
    await f.run();
    await f.tick(300000);
    await f.run("another");
    finish(true);
    await f.tick(1);
    assert.ok(!f.tabs[0].closed);
});

test("turning off expiry cancels an in-flight check after session end", async t => {
    let finish;
    const f = fixture(t, 1, () => new Promise(resolve => { finish = resolve; }));
    await f.run("ending");
    f.end("ending");
    await f.tick(1);
    f.configure(null);
    finish(true);
    await f.tick(600000);
    assert.ok(!f.tabs[0].closed);
});
