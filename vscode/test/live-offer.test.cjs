const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const old = { label: "CLI update required", detail: "Update", needsUpdate: true };
const missing = { label: "Not configured · 6/7", action: "Set up hooks", detail: "Run this command", revision: "r" };
const complete = { label: "Enabled · 7/7" };
const hook = command => ({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command }] }] } });
const connected = hook("/home/me/.cargo/bin/melopita hook --agent claude-code --editor");

function fixture(t, { settings = connected, plugin, statuses = [missing], installer = true, updated = true, choice } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "melopita-offer-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "settings.json");
    if (settings) fs.writeFileSync(file, JSON.stringify(settings));
    if (plugin) fs.mkdirSync(path.join(dir, "skills", plugin), { recursive: true });
    const f = { prompts: [], errors: [], enabled: [], updates: 0, saved: {}, focused: true, choice };
    const mocks = {
        vscode: { window: {
            state: { get focused() { return f.focused; } },
            async showInformationMessage(message, ...options) { f.prompts.push(message); return options.length ? f.choice : undefined; },
            showErrorMessage(message) { f.errors.push(message); }
        } },
        "./cli": { bundledInstaller: () => installer ? {} : undefined },
        "./agent-hooks": { setupHooks: "Set up hooks", settingsFiles: [file],
            inspectAgentHooks: async () => statuses.length > 1 ? statuses.shift() : statuses[0],
            enableAgentHooks: async (...args) => { f.enabled.push(args); } }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) { return mocks[id] ?? load.call(this, id, ...args); });
    delete require.cache[require.resolve("../out/live-offer")];
    const { LiveOffer } = require("../out/live-offer");
    mock.mock.restore();
    const context = { extensionPath: "test", globalState: { get: key => f.saved[key], update: async (key, value) => { f.saved[key] = value; } } };
    f.window = () => new LiveOffer(context, async () => { f.updates++; return updated; });
    return f;
}

test("someone who updates is offered live writing once, and declining changes nothing", async t => {
    const f = fixture(t, { choice: "Not Now" });
    const first = f.window();
    assert.equal(await first.show(), false);
    assert.equal(await first.show(), false);
    assert.equal(await f.window().show(), false);
    assert.equal(f.prompts.length, 1);
    assert.doesNotMatch(f.prompts[0], /updates the Melopita CLI/);
    assert.deepEqual([f.enabled, f.updates], [[], 0]);
});

test("turning it on updates an older CLI first and then adds the plugin", async t => {
    const f = fixture(t, { statuses: [old, old, missing], choice: "Turn On" });
    assert.equal(await f.window().show(), true);
    assert.match(f.prompts[0], /updates the Melopita CLI/);
    assert.equal(f.updates, 1);
    assert.deepEqual(f.enabled, [["claude-code", "r"]]);
    assert.match(f.prompts[1], /new Claude Code session/);
    assert.deepEqual(f.errors, []);
});

test("a current CLI is left alone, and setup finished elsewhere counts as done", async t => {
    const f = fixture(t, { choice: "Turn On" });
    assert.equal(await f.window().show(), true);
    assert.equal(f.updates, 0);
    const done = fixture(t, { statuses: [missing, complete], choice: "Turn On" });
    assert.equal(await done.window().show(), true);
    assert.deepEqual(done.enabled, []);
});

test("a failed update or hooks that need a review never report success", async t => {
    const failed = fixture(t, { statuses: [old], updated: false, choice: "Turn On" });
    assert.equal(await failed.window().show(), false);
    const review = { label: "Disabled for account", action: "Enable hooks for this account", detail: "Other hooks", revision: "r" };
    const f = fixture(t, { statuses: [missing, review], choice: "Turn On" });
    assert.equal(await f.window().show(), false);
    assert.match(f.errors[0], /Disabled for account/);
    for (const { enabled, prompts } of [failed, f]) assert.deepEqual([enabled, prompts.length], [[], 1]);
});

test("nobody else is asked", async t => {
    for (const options of [
        { settings: null }, { settings: hook("other hook --agent claude-code") }, { settings: { ...connected, disableAllHooks: true } },
        { plugin: "ide-live-use" }, { plugin: "melopita-live" },
        { statuses: [old], installer: false }, { statuses: [{ label: "CLI required", detail: "Install" }] }
    ]) {
        const f = fixture(t, options);
        assert.equal(await f.window().show(), false);
        assert.deepEqual([f.prompts, f.saved], [[], {}], JSON.stringify(options));
    }
});

test("a window in the background leaves the question to the one in use", async t => {
    const f = fixture(t);
    f.focused = false;
    const window = f.window();
    await window.show();
    assert.deepEqual(f.prompts, []);
    f.focused = true;
    await window.show();
    assert.equal(f.prompts.length, 1);
});

test("the hook is recognized in every form that setup writes", async t => {
    for (const command of ["'/Users/a b/.cargo/bin/melopita' hook --agent claude-code --editor",
        "& 'C:/Users/a b/.cargo/bin/melopita.exe' hook --agent claude-code --editor", "C:/melopita.exe hook --agent claude-code"]) {
        const f = fixture(t, { settings: hook(command) });
        await f.window().show();
        assert.equal(f.prompts.length, 1, command);
    }
});
