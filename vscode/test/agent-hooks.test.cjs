const test = require("node:test");
const assert = require("node:assert/strict");
const { inspectAgentHooks } = require("../out/agent-hooks");

const report = { active: 1, total: 3, command: "example", revision: "a".repeat(64), action: "enable" };

test("Gemini apps expose their own events, actions and counts", async () => {
    const cli = await inspectAgentHooks("gemini", async () => report);
    assert.equal(cli.label, "Disabled · 1/3");
    assert.equal(cli.action, "Enable all");
    assert.match(cli.detail, /BeforeTool and AfterTool.*AfterAgent/);
    assert.equal(cli.revision, report.revision);
    const desktop = await inspectAgentHooks("antigravity", async () => ({ ...report, action: "setup" }));
    assert.equal(desktop.action, "Set up hooks");
    assert.match(desktop.detail, /PreToolUse and PostToolUse.*Stop/);
    const ready = await inspectAgentHooks("claude-code", async () => ({ ...report, total: 7, active: 7, action: null }));
    assert.deepEqual(ready, { label: "Enabled · 7/7" });
});

test("global hook switches explain the effect on other commands", async () => {
    for (const [agent, total] of [["claude-code", 7], ["gemini", 3]]) {
        const status = await inspectAgentHooks(agent, async () => ({ ...report, action: "global", active: 0, total }));
        assert.equal(status.label, "Disabled for account");
        assert.match(status.detail, /other configured hooks/);
        assert.equal(status.command, undefined);
        assert.equal(status.action, "Enable hooks for this account");
    }
});

test("bad reports, old or missing CLI and shared hooks cannot authorize changes", async () => {
    for (const invalid of [{ active: 4 }, { revision: "" }, { command: "" }, { total: 5 }, { action: "unexpected" }]) {
        const result = await inspectAgentHooks("gemini", async () => ({ ...report, ...invalid }));
        assert.deepEqual([result.label, result.action], ["Unable to verify", undefined]);
    }
    const review = await inspectAgentHooks("antigravity", async () => ({ ...report, action: "review" }));
    assert.deepEqual([review.label, review.action], ["Review required", undefined]);
    for (const [code, label] of [[2, "CLI update required"], ["ENOENT", "CLI required"], [1, "Unable to verify"]]) {
        const result = await inspectAgentHooks("gemini", async () => { throw Object.assign(Error(), { code }); });
        assert.deepEqual([result.label, result.action], [label, undefined]);
    }
    // The previous CLI installs hooks that never report the end of a response.
    for (const [agent, total] of [["claude-code", 5], ["gemini", 2], ["antigravity", 2]]) {
        const old = await inspectAgentHooks(agent, async () => ({ ...report, total, active: total, action: null }));
        assert.deepEqual([old.label, old.needsUpdate], ["CLI update required", true]);
    }
});
