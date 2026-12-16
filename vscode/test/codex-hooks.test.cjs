const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "melopita-hooks-"));
after(() => fs.rmSync(root, { force: true, recursive: true }));
process.env.CODEX_HOME = path.join(root, "codex");
process.env.CARGO_HOME = path.join(root, "cargo");
fs.mkdirSync(process.env.CODEX_HOME);
const { inspectHooks, enableHooks } = require("../out/codex-hooks");
const installed = require("../out/cli").installedCli();
fs.mkdirSync(path.dirname(installed), { recursive: true });
fs.writeFileSync(installed, "");
const exe = process.platform === "win32" ? installed.replaceAll("\\", "/") : installed;
const program = /^[a-zA-Z0-9/:._-]+$/.test(exe) ? exe : process.platform === "win32"
    ? '"' + exe + '"' : "'" + exe.replaceAll("'", "'\\''") + "'";
const command = program + " hook --agent codex --editor";

function fixture() {
    const hooks = ["sessionStart", "sessionEnd", "subagentStart", "subagentStop", "postToolUse"].map((eventName, i) => ({
        key: "key." + i, eventName, command, source: "user", sourcePath: path.join(process.env.CODEX_HOME, "hooks.json"),
        matcher: i === 4 ? "^apply_patch$" : null, handlerType: "command", timeoutSec: 3, async: false,
        enabled: true, isManaged: false, trustStatus: "trusted", currentHash: "hash" + i
    }));
    const writes = [];
    const client = {
        async request(method, params) {
            if (method === "hooks/list") return { data: [{ hooks }] };
            if (method === "config/read") return { config: { features: { hooks: true } } };
            assert.equal(method, "config/batchWrite");
            writes.push(params);
            return { status: "ok" };
        }
    };
    return { client, hooks, writes, inspect: () => inspectHooks(client, [root]),
        enable: status => enableHooks(client, [root], status.revision) };
}

test("a fresh Codex home offers setup before starting an app server", async () => {
    fs.rmdirSync(process.env.CODEX_HOME);
    try {
        const f = fixture();
        assert.equal((await f.inspect()).action, "Set up Codex");
        assert.equal(fs.existsSync(process.env.CODEX_HOME), false);
    } finally { fs.mkdirSync(process.env.CODEX_HOME); }
});

test("Codex needs five distinct trusted and enabled Melopita events", async () => {
    const f = fixture();
    assert.deepEqual(await f.inspect(), { label: "Enabled · 5/5" });
    f.hooks[4].matcher = "^other$";
    f.hooks.push({ ...f.hooks[0], key: "duplicate" });
    assert.equal((await f.inspect()).action, "Set up Codex");
    f.hooks.length = 0;
    assert.equal((await f.inspect()).label, "Not configured · 0/5");
    assert.deepEqual(f.writes, []);
});

test("one click re-enables only disabled user hooks and preserves their existing trust", async () => {
    const f = fixture();
    for (const hook of f.hooks) hook.enabled = false;
    const expected = Object.fromEntries(f.hooks.map(h => [h.key, { enabled: true }]));
    for (const other of [{ source: "project" }, { source: "plugin" }, { isManaged: true },
        { sourcePath: path.join(root, "other.json") }, { command: command + " extra" }]) {
        f.hooks.push({ ...f.hooks[0], key: "other-" + f.hooks.length, ...other });
    }
    const status = await f.inspect();
    assert.equal(status.action, "Enable all");
    await f.enable(status);
    assert.deepEqual(f.writes, [{ edits: [{ keyPath: "hooks.state", value: expected, mergeStrategy: "upsert" }], reloadUserConfig: true }]);
});

test("approval is explicit, limited to reviewed definitions and blocked on stale clicks", async () => {
    const f = fixture();
    f.hooks[4].trustStatus = "untrusted";
    f.hooks[1].enabled = false;
    const shown = await f.inspect();
    assert.equal(shown.action, "Trust & enable all");
    assert.equal(shown.command, command);
    assert.match(shown.detail, /PostToolUse \(apply_patch\)/);
    f.hooks[4].currentHash = "changed";
    await assert.rejects(() => f.enable(shown), /changed/);
    assert.deepEqual(f.writes, []);
    await f.enable(await f.inspect());
    assert.deepEqual(f.writes[0].edits[0].value, {
        "key.1": { enabled: true }, "key.4": { enabled: true, trusted_hash: "changed" }
    });
    const original = f.hooks[4];
    for (const custom of [{ async: true }, { statusMessage: "custom" }, { additionalContextLimit: 0 }, { environmentId: "other" }]) {
        f.hooks[4] = { ...original, ...custom };
        assert.equal((await f.inspect()).action, undefined);
    }
});

test("failed, ambiguous or inconsistent discovery cannot authorize a change", async () => {
    const f = fixture();
    f.hooks[1].enabled = false;
    f.hooks.push({ ...f.hooks[1], key: "duplicate" });
    assert.equal((await f.inspect()).action, undefined);
    f.client.request = async () => ({ data: [{ hooks: f.hooks }, { hooks: [] }] });
    assert.equal((await inspectHooks(f.client, ["a", "b"])).label, "Varies by folder");
    f.client.request = async () => { throw Error("offline"); };
    assert.equal((await f.inspect()).label, "Unable to verify");
});

test("Codex-wide hook support is a separate, explicitly labelled action", async () => {
    const f = fixture();
    f.hooks.length = 0;
    const request = f.client.request;
    f.client.request = (method, params) => method === "config/read"
        ? { config: { features: { hooks: false } } } : request(method, params);
    const status = await f.inspect();
    assert.equal(status.label, "Disabled for account");
    assert.equal(status.action, "Enable hooks for this account");
    assert.match(status.detail, /other trusted hooks/);
    await f.enable(status);
    assert.deepEqual(f.writes[0].edits, [{ keyPath: "features.hooks", value: true, mergeStrategy: "replace" }]);
});
