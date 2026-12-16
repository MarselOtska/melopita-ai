const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

const extensionPath = path.resolve("extensions", "Melopita");
const bundled = path.join(extensionPath, "bin", "melopita.exe");
const installed = path.resolve("user", ".cargo", "bin", "melopita.exe");
const installer = path.join(extensionPath, "bin", "melopita-setup.exe");

function fixture(t, { present = false, universal = false, failure = false, unix = false } = {}) {
    const commands = {}, env = new Map(), state = new Map(), installs = [], terminals = [], errors = [], prompts = [];
    let answer;
    const vscode = {
        commands: { registerCommand(id, run) { commands[id] = run; }, executeCommand() {} },
        ProgressLocation: { Notification: 1 },
        window: {
            showInformationMessage(message, ...options) {
                prompts.push({ message, options });
                return Promise.resolve(answer);
            },
            showErrorMessage(message) { errors.push(message); },
            withProgress: (_, run) => run(),
            createTerminal: options => ({ show: () => terminals.push(options) })
        }
    };
    const mocks = {
        vscode,
        "./cli": {
            installedCli: () => installed,
            bundledInstaller: () => universal ? undefined : unix
                ? { kind: "unix", file: bundled } : { kind: "windows", file: installer },
            resolveCli: () => present ? installed : universal ? "melopita" : bundled
        },
        "./unix": {
            async installUnixCli(file, destination) {
                installs.push([file, destination]);
                if (failure) throw new Error("blocked");
                present = true;
            },
            shellProfile: () => undefined
        },
        "node:fs": { existsSync: file => file === installed && present },
        "node:child_process": {
            execFile(file, args, _, done) {
                installs.push([file, args]);
                present = !failure;
                done(failure ? Error("blocked") : null, "", "");
            }
        }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return mocks[id] ?? load.call(this, id, ...args);
    });
    delete require.cache[require.resolve("../out/cli-setup")];
    const { registerCli } = require("../out/cli-setup");
    mock.mock.restore();
    const context = {
        extensionPath, subscriptions: [],
        globalState: { get: key => state.get(key), update: (key, value) => state.set(key, value) },
        environmentVariableCollection: { append: (key, value) => env.set(key, value), delete: key => env.delete(key) }
    };
    return {
        commands, env, installs, terminals, errors, prompts,
        choose(value) { answer = value; },
        async activate(choice) {
            answer = choice;
            registerCli(context);
            await new Promise(resolve => setImmediate(resolve));
        }
    };
}

test("dismissing the one-time offer keeps the bundled CLI available without installing", async t => {
    const f = fixture(t);
    await f.activate();
    await f.activate();
    assert.equal(f.prompts.length, 1);
    assert.equal(f.env.get("PATH"), path.delimiter + path.dirname(bundled));
    await f.commands["melopita.installCli"]();
    await f.commands["melopita.setup"]();
    assert.deepEqual(f.installs, []);
    assert.deepEqual(f.terminals, []);
});

test("global installation works later, refreshes PATH and leaves agent setup separate", async t => {
    const f = fixture(t);
    await f.activate("Not Now");
    f.choose("Install CLI Globally");
    await f.commands["melopita.installCli"]();
    assert.deepEqual(f.installs, [[installer, ["/quiet"]]]);
    assert.equal(f.env.get("PATH"), path.delimiter + path.dirname(installed));
    assert.deepEqual(f.terminals, []);
    await f.commands["melopita.setup"]();
    assert.equal(f.installs.length, 1);
    assert.equal(f.terminals[0].shellPath, installed);
});

test("the combined offer launches init from the stable path only after installation", async t => {
    const f = fixture(t);
    await f.activate("Install & Set Up Agents");
    assert.equal(f.installs.length, 1);
    assert.equal(f.terminals[0].shellPath, installed);
    assert.deepEqual(f.terminals[0].shellArgs, ["init"]);
});

test("a failed installation leaves the bundled CLI available and never starts init", async t => {
    const f = fixture(t, { failure: true });
    await f.activate();
    f.choose("Install & Set Up Agents");
    await f.commands["melopita.setup"]();
    assert.match(f.errors[0], /blocked/);
    assert.equal(f.env.get("PATH"), path.delimiter + path.dirname(bundled));
    assert.deepEqual(f.terminals, []);
});

test("an existing installation is available without an offer or automatic replacement", async t => {
    const f = fixture(t, { present: true });
    await f.activate();
    await f.commands["melopita.setup"]();
    assert.equal(f.env.get("PATH"), path.delimiter + path.dirname(installed));
    assert.deepEqual(f.prompts, []);
    assert.deepEqual(f.installs, []);
});

test("the universal package clears a stale bundled path without adding the working directory", async t => {
    const f = fixture(t, { universal: true });
    f.env.set("PATH", "old-bin");
    await f.activate();
    assert.equal(f.env.has("PATH"), false);
    assert.deepEqual(f.prompts, []);
});

test("macOS and Linux wait for consent and run init from the installed copy", async t => {
    const f = fixture(t, { unix: true });
    await f.activate("Not Now");
    await f.commands["melopita.setup"]();
    assert.deepEqual(f.installs, []);
    assert.deepEqual(f.terminals, []);
    f.choose("Install & Set Up Agents");
    await f.commands["melopita.setup"]();
    assert.deepEqual(f.installs, [[bundled, installed]]);
    assert.equal(f.env.get("PATH"), path.delimiter + path.dirname(installed));
    assert.equal(f.terminals[0].shellPath, installed);
    assert.deepEqual(f.terminals[0].shellArgs, ["init"]);
    assert.ok(f.prompts.every(p => !p.message.includes("Windows")));
});

test("macOS and Linux keep using the bundled CLI if installation fails", async t => {
    const f = fixture(t, { unix: true, failure: true });
    await f.activate("Install & Set Up Agents");
    assert.match(f.errors[0], /blocked/);
    assert.equal(f.env.get("PATH"), path.delimiter + path.dirname(bundled));
    assert.deepEqual(f.terminals, []);
});
